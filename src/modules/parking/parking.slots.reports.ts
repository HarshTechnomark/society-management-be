import { Op, QueryTypes } from 'sequelize';
import { LocationNode, ParkingSlot, SlotAllotment, sequelize } from '../../models';
import type { Ctx } from '../../types/context';
import { ReadTimeoutError } from '../gate/gate.public';
import { locations } from '../society-setup/society-setup.public';
import {
  OPEN_VIOLATION_STATUSES,
  VEHICLE_CLASSES,
  type Occupancy,
  type VehicleClass,
} from './parking.constants';
import { locationNotFound, societyIdOf, todayOf } from './parking.shared';
import type { ClassCounts, MapDto, ParkingSummaryDto } from './parking.types';

/**
 * Part 19.1 read models: `GET /parking/summary` (8.2), `GET /parking/map` (8.2) and module 24's `parkingReports.occupancy` (9.4, T19-41), which
 * share ONE reader (`summaryAsOf`) so the figures always agree. Read-only, scoped by `societyId`, no audit. With a deadline every SELECT carries
 * the MySQL `MAX_EXECUTION_TIME` hint and a wall-clock timer, and an expired deadline throws module 17's `ReadTimeoutError` (module 24 maps it to
 * `504 REPORT_TIMEOUT`). `replica` is accepted; there is no replica yet.
 *
 * Figures (as of `asOf`): `total` = non-archived slots of every usage; `byClass` counts the allottable slots (RESIDENT, DIFFERENTLY_ABLED) by
 * class: `allotted` = covered by an ACTIVE (or since ENDED) holder allotment on `asOf`, `outOfService` = OUT_OF_SERVICE and not allotted,
 * `free` = ACTIVE and not allotted (so `allotted + free + outOfService = total` of the class); `guest` = GUEST-usage slots and the distinct slots
 * with an ACTIVE guest allotment that started on or before `asOf`; `waitlist` = WAITING + OFFERED entries by class; `pendingVehicles` and
 * `openViolations` are current counts.
 */
export { ReadTimeoutError };
export type ReadOpts = { deadlineMs?: number; replica?: boolean };

const TIMEOUT_ERRNO = new Set([3024, 1317, 1969]);

async function select<T extends object>(
  sql: string,
  replacements: Record<string, unknown>,
  opts: ReadOpts,
): Promise<T[]> {
  if (opts.deadlineMs === undefined)
    return sequelize.query<T>(sql, { replacements, type: QueryTypes.SELECT });
  const ms = Math.floor(Number(opts.deadlineMs));
  if (!Number.isFinite(ms) || ms <= 0) throw new ReadTimeoutError(opts.deadlineMs);
  const hinted = sql.replace(/^\s*SELECT/i, `SELECT /*+ MAX_EXECUTION_TIME(${ms}) */`);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      sequelize.query<T>(hinted, { replacements, type: QueryTypes.SELECT }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ReadTimeoutError(ms)), ms);
      }),
    ]);
  } catch (err) {
    const e = err as { original?: { errno?: number }; parent?: { errno?: number } };
    if (TIMEOUT_ERRNO.has(Number(e?.original?.errno ?? e?.parent?.errno))) throw new ReadTimeoutError(ms);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** A holder allotment covering `:asOf` (ACTIVE today, or ACTIVE/ENDED for a past date). */
const HOLDER_ON = `SELECT 1 FROM slot_allotments a WHERE a.societyId = s.societyId AND a.slotId = s.id
  AND a.status IN ('ACTIVE','ENDED') AND a.tenure IN ('OWNED','SOCIETY_ALLOTTED') AND a.parentAllotmentId IS NULL
  AND a.fromDate <= :asOf AND (a.toDate IS NULL OR a.toDate >= :asOf)`;

/** The 8.2 summary as of `asOf` (`YYYY-MM-DD`, society local). */
export async function summaryAsOf(
  societyId: number,
  asOf: string,
  opts: ReadOpts = {},
): Promise<ParkingSummaryDto> {
  const started = Date.now();
  const left = (): ReadOpts => {
    if (opts.deadlineMs === undefined) return opts;
    const rest = opts.deadlineMs - (Date.now() - started);
    if (rest <= 0) throw new ReadTimeoutError(opts.deadlineMs);
    return { ...opts, deadlineMs: rest };
  };
  const rep = { sid: societyId, asOf };
  const classes = await select<{
    vehicleClass: VehicleClass;
    total: number;
    allotted: number;
    oos: number;
    free: number;
  }>(
    `SELECT s.vehicleClass,
            COUNT(*) AS total,
            SUM(CASE WHEN EXISTS (${HOLDER_ON}) THEN 1 ELSE 0 END) AS allotted,
            SUM(CASE WHEN s.status = 'OUT_OF_SERVICE' AND NOT EXISTS (${HOLDER_ON}) THEN 1 ELSE 0 END) AS oos,
            SUM(CASE WHEN s.status = 'ACTIVE' AND NOT EXISTS (${HOLDER_ON}) THEN 1 ELSE 0 END) AS free
       FROM parking_slots s
      WHERE s.societyId = :sid AND s.status <> 'ARCHIVED' AND s.slotUsage IN ('RESIDENT','DIFFERENTLY_ABLED')
      GROUP BY s.vehicleClass`,
    rep,
    left(),
  );
  const [totals] = await select<{ total: number; guestTotal: number }>(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN s.slotUsage = 'GUEST' THEN 1 ELSE 0 END) AS guestTotal
       FROM parking_slots s WHERE s.societyId = :sid AND s.status <> 'ARCHIVED'`,
    rep,
    left(),
  );
  const [guest] = await select<{ occupied: number }>(
    `SELECT COUNT(DISTINCT a.slotId) AS occupied FROM slot_allotments a
      WHERE a.societyId = :sid AND a.tenure = 'GUEST' AND a.status = 'ACTIVE' AND a.fromDate <= :asOf`,
    rep,
    left(),
  );
  const waits = await select<{ vehicleClass: VehicleClass; n: number }>(
    `SELECT w.vehicleClass, COUNT(*) AS n FROM parking_waitlist w
      WHERE w.societyId = :sid AND w.status IN ('WAITING','OFFERED') GROUP BY w.vehicleClass`,
    rep,
    left(),
  );
  const [other] = await select<{ pending: number; violations: number }>(
    `SELECT (SELECT COUNT(*) FROM vehicles v WHERE v.societyId = :sid AND v.status = 'PENDING_VERIFICATION') AS pending,
            (SELECT COUNT(*) FROM parking_violations p WHERE p.societyId = :sid AND p.status IN (:open)) AS violations`,
    { ...rep, open: [...OPEN_VIOLATION_STATUSES] },
    left(),
  );
  const empty = (): ClassCounts => ({ total: 0, allotted: 0, free: 0, outOfService: 0 });
  const byClass = { FOUR_WHEELER: empty(), TWO_WHEELER: empty() } as Record<VehicleClass, ClassCounts>;
  for (const c of classes)
    byClass[c.vehicleClass] = {
      total: Number(c.total),
      allotted: Number(c.allotted ?? 0),
      free: Number(c.free ?? 0),
      outOfService: Number(c.oos ?? 0),
    };
  const waitlist = Object.fromEntries(VEHICLE_CLASSES.map(k => [k, 0])) as Record<VehicleClass, number>;
  for (const w of waits) waitlist[w.vehicleClass] = Number(w.n);
  return {
    total: Number(totals?.total ?? 0),
    byClass,
    guest: { total: Number(totals?.guestTotal ?? 0), occupied: Number(guest?.occupied ?? 0) },
    waitlist,
    pendingVehicles: Number(other?.pending ?? 0),
    openViolations: Number(other?.violations ?? 0),
  };
}

/** `GET /parking/summary` (today). */
export const summary = (ctx: Ctx): Promise<ParkingSummaryDto> => summaryAsOf(societyIdOf(ctx), todayOf(ctx));

/** `GET /parking/map?locationNodeId=` (8.2): the slots of one ACTIVE node with positions and today's occupancy. */
export async function mapOf(ctx: Ctx, locationNodeId: number): Promise<MapDto> {
  const sid = societyIdOf(ctx);
  const node = await LocationNode.findOne({ where: { id: locationNodeId, societyId: sid } });
  if (!node || node.status !== 'ACTIVE') throw locationNotFound();
  const path = (await locations.get(sid, locationNodeId))?.pathLabel ?? node.name;
  const today = todayOf(ctx);
  const slots = await ParkingSlot.findAll({
    where: { societyId: sid, locationNodeId, status: { [Op.ne]: 'ARCHIVED' } },
    order: [['slotCode', 'ASC']],
  });
  const ids = slots.map(s => s.id);
  const live = ids.length
    ? await SlotAllotment.findAll({
        where: {
          societyId: sid,
          slotId: { [Op.in]: ids },
          status: 'ACTIVE',
          fromDate: { [Op.lte]: today },
          [Op.or]: [{ toDate: null }, { toDate: { [Op.gte]: today } }, { tenure: 'GUEST' }],
        },
        attributes: ['slotId', 'tenure', 'parentAllotmentId'],
      })
    : [];
  const guest = new Set(live.filter(a => a.tenure === 'GUEST').map(a => a.slotId));
  const held = new Set(
    live.filter(a => a.tenure !== 'GUEST' && a.parentAllotmentId === null).map(a => a.slotId),
  );
  const occupancy = (s: ParkingSlot): Occupancy =>
    s.status === 'OUT_OF_SERVICE'
      ? 'OUT_OF_SERVICE'
      : guest.has(s.id)
        ? 'GUEST'
        : held.has(s.id)
          ? 'ALLOTTED'
          : 'FREE';
  return {
    location: { id: locationNodeId, pathLabel: path },
    slots: slots.map(s => ({
      id: s.id,
      slotCode: s.slotCode,
      mapX: s.mapX,
      mapY: s.mapY,
      vehicleClass: s.vehicleClass,
      slotUsage: s.slotUsage,
      isEvCharging: Boolean(s.isEvCharging),
      status: s.status,
      occupancy: occupancy(s),
    })),
  };
}
