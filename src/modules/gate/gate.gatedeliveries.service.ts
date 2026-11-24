import { Op, type WhereOptions } from 'sequelize';
import { Delivery, Unit } from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import type { Ctx } from '../../types/context';
import { LIMITS, type DeliveryStatus } from './gate.constants';
import { gatePorts } from './gate.ports';
import { societyIdOf, unitLabels } from './gate.shared';

/** Part 17.2: 8.7.2 parcels at the gate (the writes are the foundation core: `receiveDelivery`, `collectDelivery`, `returnDelivery`). */

export interface GateDeliveryItem {
  id: number;
  unitId: number;
  unitLabel: string | null;
  courierName: string;
  recipientName: string | null;
  packageCount: number;
  shelfLabel: string | null;
  isPerishable: boolean;
  status: DeliveryStatus;
  receivedAt: Date;
  ageHours: number;
  codeLocked: boolean;
  handoverAllowed: boolean;
  photoUrl: string | null;
  version: number;
}

export async function listGateDeliveries(
  ctx: Ctx,
  q: {
    status: DeliveryStatus;
    unitId?: number;
    olderThanHours?: number;
    q?: string;
    sortOrder?: 'asc' | 'desc';
    page: number;
    limit: number;
  },
): Promise<{
  data: GateDeliveryItem[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}> {
  const societyId = societyIdOf(ctx);
  const at = now();
  const and: WhereOptions[] = [{ societyId }, { status: q.status }];
  if (q.unitId) and.push({ unitId: q.unitId });
  if (q.olderThanHours !== undefined)
    and.push({ receivedAt: { [Op.lte]: new Date(at.getTime() - q.olderThanHours * 3_600_000) } });
  if (q.q) {
    const like = `%${q.q.replace(/[%_\\]/g, m => `\\${m}`)}%`;
    const units = await Unit.findAll({
      where: { societyId, label: { [Op.like]: like } },
      attributes: ['id'],
      limit: 200,
    });
    and.push({
      [Op.or]: [
        { courierName: { [Op.like]: like } },
        ...(units.length ? [{ unitId: { [Op.in]: units.map(u => u.id!) } }] : []),
      ],
    });
  }
  const dir = (q.sortOrder ?? 'asc').toUpperCase();
  const r = await Delivery.findAndCountAll({
    where: { [Op.and]: and },
    order: [
      ['receivedAt', dir],
      ['id', dir],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const labels = await unitLabels(
    societyId,
    r.rows.map(d => d.unitId),
  );
  const data: GateDeliveryItem[] = [];
  for (const d of r.rows) {
    let photoUrl: string | null = null;
    if (d.photoFileId)
      try {
        photoUrl = (await gatePorts().files.downloadUrl(d.photoFileId, 5))?.url ?? null;
      } catch (err) {
        logger.warn({ err }, 'gate delivery photo url failed');
      }
    data.push({
      id: d.id,
      unitId: d.unitId,
      unitLabel: labels.get(d.unitId) ?? null,
      courierName: d.courierName,
      recipientName: d.recipientName,
      packageCount: d.packageCount,
      shelfLabel: d.shelfLabel,
      isPerishable: !!d.isPerishable,
      status: d.status,
      receivedAt: d.receivedAt,
      ageHours: Math.floor((at.getTime() - d.receivedAt.getTime()) / 3_600_000),
      codeLocked: d.codeAttempts >= LIMITS.deliveryCodeMaxAttempts,
      handoverAllowed: !!d.handoverAllowedUntil && d.handoverAllowedUntil.getTime() > at.getTime(),
      photoUrl,
      version: d.version,
    });
  }
  return {
    data,
    pagination: { page: q.page, limit: q.limit, total: r.count, totalPages: Math.ceil(r.count / q.limit) },
  };
}
