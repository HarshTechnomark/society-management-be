import { Op, QueryTypes } from 'sequelize';
import { Resident, SlotAllotment, Vehicle, VehicleSticker, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { audit } from '../../utils/audit';
import { ValidationError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { getSocietyInfo } from '../access-control/access-control.access';
import { AUDIT, ENTITY, LIMITS, REGISTERED_STATUSES } from './parking.constants';
import {
  cacheMode,
  firstName,
  normaliseForLookup,
  searchFragment,
  searchOrder,
  yearYYOf,
} from './parking.rules';
import { parkingSettings, slotCodes, societyIdOf, unitLabels } from './parking.shared';
import { DEFAULT_TZ, addDaysYmd, startOfLocalDay, todayIn } from './parking.time';
import type { CacheFeedDto, CacheItem, LookupResult } from './parking.types';

/**
 * Part 19.2 lookup, search and the guard cache feed (8.12, 8.23, BR-19-59 … 61). Shapes carry only plate, class, make / model / colour, flat
 * label, slot codes, owner first name, sticker numbers and status: never phones, emails, files or reporter data. `vehicles.lookup` (service API)
 * does not audit; the HTTP routes audit every lookup and search (`parking.vehicle.looked_up`, entityId = the normalised query).
 */

type Resolved = { tz: string; today: string; showOwner: boolean };
async function resolve(societyId: number): Promise<Resolved> {
  const tz = (await getSocietyInfo(societyId))?.timezone || DEFAULT_TZ;
  const s = await parkingSettings(societyId);
  return { tz, today: todayIn(now(), tz), showOwner: s.lookupShowsOwnerName };
}

/** The flats' ACTIVE non-guest slot codes covering `date` (holder or user), by unit. */
export async function slotCodesByUnit(
  societyId: number,
  unitIds: number[],
  date: string,
): Promise<Map<number, string[]>> {
  const want = [...new Set(unitIds)];
  const out = new Map<number, string[]>();
  if (!want.length) return out;
  const rows = await SlotAllotment.findAll({
    where: {
      societyId,
      unitId: { [Op.in]: want },
      status: 'ACTIVE',
      tenure: { [Op.ne]: 'GUEST' },
      fromDate: { [Op.lte]: date },
      [Op.or]: [{ toDate: null }, { toDate: { [Op.gte]: date } }],
    },
    attributes: ['id', 'unitId', 'slotId'],
    order: [['id', 'ASC']],
  });
  const codes = await slotCodes(
    societyId,
    rows.map(r => r.slotId),
  );
  for (const r of rows) {
    const list = out.get(r.unitId!) ?? [];
    const code = codes.get(r.slotId);
    if (code && !list.includes(code)) list.push(code);
    out.set(r.unitId!, list);
  }
  return out;
}
async function ownerFirstNames(societyId: number, rows: Vehicle[]): Promise<Map<number, string | null>> {
  const ids = [...new Set(rows.map(r => r.ownerResidentId).filter((x): x is number => !!x))];
  if (!ids.length) return new Map();
  const found = await Resident.findAll({
    where: { societyId, id: { [Op.in]: ids } },
    attributes: ['id', 'name'],
    paranoid: false,
  });
  return new Map(found.map(r => [r.id!, firstName(r.name)]));
}

/** RESIDENT results of registered vehicles (one query per related table). */
async function residentResults(societyId: number, rows: Vehicle[], r: Resolved): Promise<LookupResult[]> {
  if (!rows.length) return [];
  const labels = await unitLabels(
    societyId,
    rows.map(v => v.unitId),
  );
  const slots = await slotCodesByUnit(
    societyId,
    rows.map(v => v.unitId),
    r.today,
  );
  const owners = r.showOwner ? await ownerFirstNames(societyId, rows) : new Map<number, string | null>();
  const stickers = await VehicleSticker.findAll({
    where: { societyId, vehicleId: { [Op.in]: rows.map(v => v.id) }, status: 'ISSUED' },
    attributes: ['id', 'vehicleId', 'stickerNo'],
    order: [['id', 'ASC']],
  });
  return rows.map(v => ({
    kind: 'RESIDENT' as const,
    regNo: v.regNo!,
    vehicleClass: v.vehicleClass,
    make: v.make,
    model: v.model,
    colour: v.colour,
    status: v.status,
    unitLabel: labels.get(v.unitId) ?? '',
    slots: slots.get(v.unitId) ?? [],
    ...(r.showOwner
      ? { ownerFirstName: v.ownerResidentId ? (owners.get(v.ownerResidentId) ?? null) : null }
      : {}),
    stickers: stickers.filter(s => s.vehicleId === v.id).map(s => s.stickerNo),
    vehicleId: v.id,
    unitId: v.unitId,
  }));
}

/**
 * BR-19-59 `vehicles.lookup(societyId, regNo)`: a registered vehicle (PENDING_VERIFICATION, ACTIVE, BLOCKED), else an ACTIVE or SCHEDULED guest
 * allotment of today with that `guestRegNo`, else `{ kind: 'NONE' }`. `422 VEHICLE_NUMBER_INVALID` when the text cannot be normalised.
 */
export async function lookupVehicle(societyId: number, raw: string): Promise<LookupResult> {
  const r = await resolve(societyId);
  const regNo = normaliseForLookup(raw, yearYYOf(r.today));
  const v = await Vehicle.findOne({
    where: { societyId, regNo, status: { [Op.in]: [...REGISTERED_STATUSES] } },
  });
  if (v) return (await residentResults(societyId, [v], r))[0]!;
  const dayStart = startOfLocalDay(r.today, r.tz);
  const dayEnd = startOfLocalDay(addDaysYmd(r.today, 1), r.tz);
  const g = await SlotAllotment.findOne({
    where: {
      societyId,
      tenure: 'GUEST',
      guestRegNo: regNo,
      status: { [Op.in]: ['ACTIVE', 'SCHEDULED'] },
      guestStartsAt: { [Op.lt]: dayEnd },
      guestEndsAt: { [Op.gte]: dayStart },
    },
    order: [
      ['status', 'ASC'], // ACTIVE before SCHEDULED
      ['guestStartsAt', 'ASC'],
    ],
  });
  if (g) {
    const code = (await slotCodes(societyId, [g.slotId])).get(g.slotId) ?? '';
    const host = g.unitId ? ((await unitLabels(societyId, [g.unitId])).get(g.unitId) ?? null) : null;
    return {
      kind: 'GUEST',
      regNo,
      guestName: g.guestName,
      hostUnitLabel: host,
      slotCode: code,
      guestEndsAt: g.guestEndsAt!.toISOString(),
      status: g.status,
    };
  }
  return { kind: 'NONE', regNo };
}

const auditLookup = (ctx: Ctx, query: string, after: Record<string, unknown>) =>
  audit(ctx, {
    action: AUDIT.vehicleLookedUp,
    entityType: ENTITY.vehicle,
    entityId: query as never,
    entityLabel: query,
    after,
    societyId: societyIdOf(ctx),
  });

/** 8.12 `GET /vehicles/lookup` and `GET /gate/vehicles/lookup`: the lookup plus its audit row (`via`: admin or gate). */
export async function lookupRoute(ctx: Ctx, raw: string, via: 'admin' | 'gate'): Promise<LookupResult> {
  const out = await lookupVehicle(societyIdOf(ctx), raw);
  await auditLookup(ctx, out.regNo, { kind: out.kind, via, mode: 'LOOKUP' });
  return out;
}

/**
 * The search statement of 8.23 (`q` already normalised by `searchFragment`): ids of at most 10 registered vehicles whose `regNo` contains
 * `q`, exact match first. It scans `ix_v_reg (societyId, regNo)` within one society; T19-30 times it at 10,000 vehicles (p95 under 50 ms).
 */
export async function searchVehicleIds(societyId: number, q: string): Promise<number[]> {
  const ids = await sequelize.query<{ id: number }>(
    `SELECT id FROM vehicles FORCE INDEX (ix_v_reg)
      WHERE societyId = :societyId AND status IN (:statuses) AND regNo LIKE :like
      ORDER BY (regNo = :q) DESC, regNo ASC, id ASC LIMIT ${LIMITS.searchRows}`,
    {
      replacements: { societyId, statuses: [...REGISTERED_STATUSES], like: `%${q}%`, q },
      type: QueryTypes.SELECT,
    },
  );
  return ids.map(x => Number(x.id));
}

/** BR-19-60 / 8.23 search: `regNo LIKE '%q%'` among registered vehicles, exact match first then `regNo`, at most 10 rows; audited. */
export async function searchVehicles(ctx: Ctx, rawQ: string): Promise<LookupResult[]> {
  const societyId = societyIdOf(ctx);
  const q = searchFragment(rawQ);
  const r = await resolve(societyId);
  const ids = await searchVehicleIds(societyId, q);
  const rows = ids.length ? await Vehicle.findAll({ where: { societyId, id: { [Op.in]: ids } } }) : [];
  const out = await residentResults(societyId, searchOrder(rows, q), r);
  await auditLookup(ctx, q, { via: 'gate', mode: 'SEARCH', rows: out.length });
  return out;
}

/**
 * BR-19-61 delta ids: vehicles changed after `since`, plus the registered vehicles of every flat whose slot codes may have changed after it
 * (a non-guest allotment written by a route or the daily job, or an open allotment's slot edited, e.g. a renamed code). Ordered by
 * `updatedAt`, `id`; at most `limit` ids (the caller asks for one more than the cap to detect an overflow).
 */
const utcSql = (d: Date): string => d.toISOString().replace('T', ' ').replace('Z', '');
async function deltaIds(societyId: number, since: Date, limit: number): Promise<number[]> {
  const rows = await sequelize.query<{ id: number }>(
    `SELECT v.id FROM vehicles v
      WHERE v.societyId = :societyId
        AND (v.updatedAt > :since
          OR (v.status IN (:statuses) AND v.unitId IN (
                SELECT a.unitId FROM slot_allotments a
                 WHERE a.societyId = :societyId AND a.tenure <> 'GUEST' AND a.unitId IS NOT NULL AND a.updatedAt > :since
                UNION
                SELECT a.unitId FROM slot_allotments a JOIN parking_slots s ON s.id = a.slotId
                 WHERE a.societyId = :societyId AND a.tenure <> 'GUEST' AND a.unitId IS NOT NULL
                   AND a.status IN ('SCHEDULED','ACTIVE') AND s.updatedAt > :since)))
      ORDER BY v.updatedAt ASC, v.id ASC LIMIT ${limit}`,
    {
      // raw replacements format a Date in the process time zone: pass the UTC wall time the columns store
      replacements: { societyId, since: utcSql(since), statuses: [...REGISTERED_STATUSES] },
      type: QueryTypes.SELECT,
    },
  );
  return rows.map(x => Number(x.id));
}

/**
 * BR-19-61 / 8.23 cache feed. `since` within 7 days → the vehicles changed after it, including the vehicles of flats whose allotments or slot
 * codes changed (rows that left the registered statuses carry `deleted: true`). Otherwise, or when the delta would exceed 20,000 rows (no
 * silent truncation), a full snapshot (`full: true`, registered vehicles only, at most 20,000, audited `parking.vehicle.cache_downloaded`).
 */
export async function cacheFeed(ctx: Ctx, sinceRaw: string | undefined): Promise<CacheFeedDto> {
  const societyId = societyIdOf(ctx);
  const at = now();
  let since: Date | null = null;
  if (sinceRaw !== undefined) {
    since = new Date(sinceRaw);
    if (Number.isNaN(since.getTime()))
      throw new ValidationError([{ field: 'since', message: 'Use an ISO instant' }]);
  }
  let mode = cacheMode(since, at);
  let rows: Vehicle[] = [];
  if (mode === 'DELTA') {
    const ids = await deltaIds(societyId, since!, LIMITS.cacheFullMax + 1);
    if (ids.length > LIMITS.cacheFullMax) mode = 'FULL';
    else if (ids.length) {
      const byId = new Map(
        (await Vehicle.findAll({ where: { societyId, id: { [Op.in]: ids } } })).map(v => [v.id, v]),
      );
      rows = ids.map(id => byId.get(id)).filter((v): v is Vehicle => !!v);
    }
  }
  if (mode === 'FULL')
    rows = await Vehicle.findAll({
      where: { societyId, status: { [Op.in]: [...REGISTERED_STATUSES] } },
      order: [['id', 'ASC']],
      limit: LIMITS.cacheFullMax,
    });
  const r = await resolve(societyId);
  const labels = await unitLabels(
    societyId,
    rows.map(v => v.unitId),
  );
  const live = rows.filter(v => REGISTERED_STATUSES.includes(v.status));
  const slots = await slotCodesByUnit(
    societyId,
    live.map(v => v.unitId),
    r.today,
  );
  const owners = r.showOwner ? await ownerFirstNames(societyId, live) : new Map<number, string | null>();
  const items: CacheItem[] = rows.map(v => {
    const deleted = !REGISTERED_STATUSES.includes(v.status);
    return {
      regNo: v.regNo,
      vehicleClass: v.vehicleClass,
      make: deleted ? null : v.make,
      colour: deleted ? null : v.colour,
      unitLabel: labels.get(v.unitId) ?? '',
      slots: deleted ? [] : (slots.get(v.unitId) ?? []),
      ownerFirstName: deleted || !v.ownerResidentId ? null : (owners.get(v.ownerResidentId) ?? null),
      status: v.status,
      deleted,
    };
  });
  if (mode === 'FULL')
    await audit(ctx, {
      action: AUDIT.vehicleCacheDownloaded,
      entityType: ENTITY.vehicle,
      entityId: 'cache' as never,
      after: { rows: items.length, since: sinceRaw ?? null },
      societyId,
    });
  return { full: mode === 'FULL', serverTime: at.toISOString(), items };
}
