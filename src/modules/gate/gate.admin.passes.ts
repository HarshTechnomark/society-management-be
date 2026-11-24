import { Op, type WhereOptions } from 'sequelize';
import { Delivery, VisitorPass } from '../../models';
import { now } from '../../lib/clock';
import { NotFoundError, UnprocessableError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { ERR, LIMITS } from './gate.constants';
import { deliveryDto, passDto } from './gate.dto';
import { returnDelivery } from './gate.deliveries.core';
import { cancelPass, createPass, type CreatePassInput } from './gate.passes.core';
import { gateTx, societyIdOf } from './gate.shared';
import { canSeeMobiles, pagination, resolveRange, type Paging } from './gate.admin.shared';

/** Admin passes (8.10.3 admin, 8.10.4) and the parcel register (8.7.4 admin rows). Admin routes never return a pass code or QR token. */

const like = (s: string) => `%${s.replace(/[\\%_]/g, m => `\\${m}`)}%`;
const DAY = 86_400_000;

/** A pass for a viewer: the plain mobile only for `residents.contacts.view` holders or the host who typed it (BR-17-59). */
export async function passView(p: VisitorPass, opts: { unmasked: boolean }) {
  const dto = await passDto(p);
  return opts.unmasked ? { ...dto, visitorMobile: p.visitorMobile } : dto;
}

export async function listAdminPasses(
  ctx: Ctx,
  q: Paging & {
    unitId?: number;
    status?: string;
    passType?: string;
    hostType?: string;
    from?: string;
    to?: string;
    q?: string;
    sortBy: 'createdAt' | 'validFrom' | 'startDate';
    sortOrder: 'asc' | 'desc';
  },
) {
  const societyId = societyIdOf(ctx);
  const and: WhereOptions[] = [{ societyId }];
  if (q.unitId) and.push({ unitId: q.unitId });
  if (q.status) and.push({ status: q.status });
  if (q.passType) and.push({ passType: q.passType });
  if (q.hostType) and.push({ hostType: q.hostType });
  if (q.from || q.to) {
    const r = resolveRange(q, { from: new Date(0), to: now() });
    and.push({ createdAt: { [Op.gte]: r.from, [Op.lt]: r.to } });
  }
  if (q.q) and.push({ visitorName: { [Op.like]: like(q.q) } });
  const { rows, count } = await VisitorPass.findAndCountAll({
    where: { [Op.and]: and },
    order: [
      [q.sortBy, q.sortOrder.toUpperCase()],
      ['id', q.sortOrder.toUpperCase()],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const unmasked = canSeeMobiles(ctx);
  return {
    items: await Promise.all(rows.map(p => passView(p, { unmasked }))),
    pagination: pagination(q, count),
  };
}

/** `POST /visitors/passes` (8.10.3 admin): a flat or the society as host; returns the pass without the code or QR token. */
export async function createAdminPass(ctx: Ctx, body: CreatePassInput) {
  const made = await gateTx(t => createPass(ctx, body, { admin: true }, t));
  const p = (await VisitorPass.findByPk(made.id))!;
  return passView(p, { unmasked: canSeeMobiles(ctx) });
}

export async function cancelAdminPass(ctx: Ctx, id: number, body: { reason?: string; version: number }) {
  const p = await gateTx(t =>
    cancelPass(ctx, id, { reason: body.reason ?? null, version: body.version, admin: true }, t),
  );
  return passView(p, { unmasked: canSeeMobiles(ctx) });
}

// ------------------------------------------------------------------ parcel register (8.7.4)
export async function listAdminDeliveries(
  ctx: Ctx,
  q: Paging & {
    from?: string;
    to?: string;
    status?: string;
    unitId?: number;
    courierName?: string;
    sortOrder: 'asc' | 'desc';
  },
) {
  const societyId = societyIdOf(ctx);
  const and: WhereOptions[] = [{ societyId }];
  if (q.from || q.to) {
    const r = resolveRange(q, { from: new Date(0), to: now() });
    if (r.to.getTime() - r.from.getTime() > LIMITS.adminRangeDays * DAY + 1)
      throw new UnprocessableError(ERR.businessRuleFailed, 'A range of at most 92 days', [
        { field: 'from', message: 'A range of at most 92 days' },
      ]);
    if (r.to.getTime() <= r.from.getTime())
      throw new UnprocessableError(ERR.businessRuleFailed, '`from` must be before `to`', [
        { field: 'from', message: '`from` must be before `to`' },
      ]);
    and.push({ receivedAt: { [Op.gte]: r.from, [Op.lt]: r.to } });
  }
  if (q.status) and.push({ status: q.status });
  if (q.unitId) and.push({ unitId: q.unitId });
  if (q.courierName) and.push({ courierName: { [Op.like]: like(q.courierName) } });
  const { rows, count } = await Delivery.findAndCountAll({
    where: { [Op.and]: and },
    order: [
      ['receivedAt', q.sortOrder.toUpperCase()],
      ['id', q.sortOrder.toUpperCase()],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const at = now();
  return {
    items: await Promise.all(rows.map(d => deliveryDto(d, at))),
    pagination: pagination(q, count),
  };
}

/** `POST /visitors/deliveries/:id/return` (BR-17-37, with the version). */
export async function returnAdminDelivery(ctx: Ctx, id: number, body: { reason: string; version: number }) {
  const societyId = societyIdOf(ctx);
  const exists = await Delivery.count({ where: { id, societyId } });
  if (!exists) throw new NotFoundError(ERR.deliveryNotFound, 'Delivery not found');
  const d = await gateTx(t => returnDelivery(ctx, id, { reason: body.reason, version: body.version }, t));
  return deliveryDto(d, now());
}
