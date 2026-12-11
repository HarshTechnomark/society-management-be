import { NotFoundError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { buildings, units as setupUnits } from '../society-setup/society-setup.public';
import { ResidentPreference } from '../../models';
import { ERR, PERM } from './resident.constants';
import { dropDefaultUnit, setDefaultUnit } from './resident.preferences.service';
import { pendingVisitorCount, sources } from './resident.sources';

type Relation = 'OWNER' | 'TENANT' | 'FAMILY';
export interface MyUnit {
  unitId: number;
  label: string;
  buildingName: string | null;
  relation: Relation;
}

const REL_ORDER: Record<Relation, number> = { OWNER: 0, TENANT: 1, FAMILY: 2 };
const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/** BR-25-8 (b): relation OWNER, TENANT, FAMILY, then unit label ascending (natural sort). */
export async function orderedUnits(ctx: Ctx): Promise<MyUnit[]> {
  const links = ctx.unitLinks ?? [];
  if (!links.length || !ctx.society) return [];
  const societyId = ctx.society.id;
  const [rows, blds] = await Promise.all([
    setupUnits.listActive(societyId, { unitIds: links.map(l => l.unitId) }),
    buildings.list(societyId, { includeArchived: true }),
  ]);
  const byId = new Map(rows.map(u => [u.id, u]));
  const bName = new Map(blds.map(b => [b.id, b.name]));
  return links
    .map(l => {
      const u = byId.get(l.unitId);
      return {
        unitId: l.unitId,
        label: u?.label ?? `#${l.unitId}`,
        buildingName: u?.buildingId ? (bName.get(u.buildingId) ?? null) : null,
        relation: l.relation,
      };
    })
    .sort((a, b) => REL_ORDER[a.relation] - REL_ORDER[b.relation] || natural.compare(a.label, b.label));
}

/**
 * BR-25-8 / BR-25-9: an explicit `unitId` must be in `ctx.unitIds` (404 UNIT_NOT_FOUND otherwise, same as a unit that does not exist);
 * without one: the stored default when still held, else the first ordered unit, else null. A stale default is dropped lazily.
 */
export async function resolveUnit(
  ctx: Ctx,
  requested: number | undefined,
  ordered?: MyUnit[],
): Promise<{ unitId: number | null; units: MyUnit[] }> {
  const list = ordered ?? (await orderedUnits(ctx));
  const held = new Set(ctx.unitIds ?? []);
  if (requested !== undefined) {
    if (!held.has(requested)) throw new NotFoundError(ERR.unitNotFound, 'Flat not found');
    return { unitId: requested, units: list };
  }
  const societyId = ctx.society!.id;
  const pref = await ResidentPreference.findOne({ where: { userId: ctx.user!.id } });
  const stored = pref?.defaultUnitBySociety?.[String(societyId)];
  if (stored && held.has(stored)) return { unitId: stored, units: list };
  if (stored) await dropDefaultUnit(ctx.user!.id, societyId);
  return { unitId: list[0]?.unitId ?? null, units: list };
}

/** 8.5 `GET /me/units`. */
export async function myUnits(ctx: Ctx) {
  const { unitId: defaultUnitId, units } = await resolveUnit(ctx, undefined);
  const canDues = ctx.permissions?.has(PERM.dues) ?? false;
  const dues = canDues
    ? await sources()
        .dues(ctx)
        .catch(() => ({ units: [] }))
    : { units: [] };
  const duesBy = new Map(dues.units.map(d => [d.unitId, d]));
  const pending = await pendingVisitorCount(
    ctx.society!.id,
    units.map(u => u.unitId),
  ).catch(() => new Map<number, number>());
  return {
    defaultUnitId,
    units: units.map(u => {
      const d = duesBy.get(u.unitId);
      return {
        unitId: u.unitId,
        label: u.label,
        buildingName: u.buildingName,
        relation: u.relation,
        isDefault: u.unitId === defaultUnitId,
        outstandingPaise: d ? d.outstandingPaise : null,
        overduePaise: d ? d.overduePaise : null,
        pendingVisitors: pending.get(u.unitId) ?? 0,
      };
    }),
  };
}

/** 8.6 `PUT /me/active-unit`. */
export async function putActiveUnit(ctx: Ctx, unitId: number): Promise<{ defaultUnitId: number }> {
  if (!(ctx.unitIds ?? []).includes(unitId)) throw new NotFoundError(ERR.unitNotFound, 'Flat not found');
  await setDefaultUnit(ctx.user!.id, ctx.society!.id, unitId);
  return { defaultUnitId: unitId };
}
