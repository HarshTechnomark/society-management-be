import { Op, type Transaction } from 'sequelize';
import { LocationNode, type Amenity, type AmenityRule } from '../../models';
import { hm } from './amenities.time';
import { rulesConfigOf } from './amenities.shared';
import type { RulesConfig } from './amenities.types';

/** Response shapes of part 18.1 (README "Response contract": amenity = 7.1 columns, TIME as `HH:mm`, + `location` + `rules`). */

export interface LocationRef {
  id: number;
  pathLabel: string;
}
export type RulesDto = RulesConfig & {
  id: number;
  amenityId: number;
  version: number;
  createdAt: Date;
  updatedAt: Date;
};

/** Module 08 path labels (`Tower A › Clubhouse`) of several location nodes, read in two queries. */
export async function locationLabels(
  societyId: number,
  nodeIds: number[],
  t?: Transaction,
): Promise<Map<number, string>> {
  const want = [...new Set(nodeIds)];
  if (!want.length) return new Map();
  const nodes = await LocationNode.findAll({
    where: { societyId, id: { [Op.in]: want } },
    attributes: ['id', 'name', 'path'],
    transaction: t,
  });
  const parts = new Set<number>();
  for (const n of nodes)
    for (const p of String(n.path ?? '')
      .split('/')
      .filter(Boolean))
      parts.add(Number(p));
  const names = new Map<number, string>(nodes.map(n => [n.id!, n.name]));
  const missing = [...parts].filter(p => !names.has(p));
  if (missing.length) {
    const rows = await LocationNode.findAll({
      where: { societyId, id: { [Op.in]: missing } },
      attributes: ['id', 'name'],
      transaction: t,
    });
    for (const r of rows) names.set(r.id!, r.name);
  }
  return new Map(
    nodes.map(n => {
      const segs = String(n.path ?? '')
        .split('/')
        .filter(Boolean)
        .map(p => names.get(Number(p)) ?? '?');
      return [n.id!, segs.length ? segs.join(' › ') : n.name];
    }),
  );
}

export function rulesDto(r: AmenityRule): RulesDto {
  return {
    id: r.id!,
    amenityId: r.amenityId,
    ...rulesConfigOf(r),
    version: r.version,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export function amenityDto(a: Amenity, rules: AmenityRule | null, pathLabel: string | undefined) {
  return {
    id: a.id!,
    name: a.name,
    amenityType: a.amenityType,
    description: a.description,
    locationNodeId: a.locationNodeId,
    location: { id: a.locationNodeId, pathLabel: pathLabel ?? '' } as LocationRef,
    coverPhotoFileId: a.coverPhotoFileId === null ? null : Number(a.coverPhotoFileId),
    capacity: a.capacity,
    bookingMode: a.bookingMode,
    slotModel: a.slotModel,
    fixedSlots: a.fixedSlots,
    openingHours: a.openingHours ?? [],
    slotGranularityMinutes: a.slotGranularityMinutes,
    minDurationMinutes: a.minDurationMinutes,
    maxDurationMinutes: a.maxDurationMinutes,
    bufferMinutes: a.bufferMinutes,
    checkInTime: hm(a.checkInTime),
    checkOutTime: hm(a.checkOutTime),
    minNights: a.minNights,
    maxNights: a.maxNights,
    status: a.status,
    inactiveReason: a.inactiveReason,
    sortOrder: a.sortOrder,
    version: a.version,
    createdBy: a.createdBy,
    updatedBy: a.updatedBy,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
    rules: rules ? rulesDto(rules) : null,
  };
}
export type AmenityDto = ReturnType<typeof amenityDto>;
