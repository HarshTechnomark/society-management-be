import { Op, QueryTypes, type Transaction } from 'sequelize';
import { ParkingSlot, ParkingWaitlist, sequelize } from '../../models';
import { pageMeta, type PageMeta } from '../../utils/pagination';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import type { Ctx } from '../../types/context';
import { AppError, ConflictError, UnprocessableError, type FieldError } from '../../utils/errors';
import { assertMakerChecker } from '../access-control/access-control.policies';
import {
  AUDIT,
  ENTITY,
  ERR,
  LOTTERY_ALGORITHM,
  NOTIFY,
  NUMBER_SERIES,
  type DrawStatus,
  type VehicleClass,
} from './parking.constants';
import { parkingPorts } from './parking.ports';
import { MASKED_UNIT_LABEL, drawKeyOf, drawRefOf, runLottery } from './parking.rules';
import {
  auditParking,
  drawNotFound,
  membersWith,
  nextParkingNo,
  notifyAfterCommit,
  parkingSettings,
  parkingTx,
  slotCodes,
  societyIdOf,
  todayOf,
  unitLabels,
  userIdOf,
  userNames,
} from './parking.shared';
import { drawMachine } from './parking.state';
import type { DrawDto, DrawSummaryDto } from './parking.types';
import { PERM } from './parking.constants';
import {
  assertSlotOfferable,
  makeOffer,
  offerNextRank,
  queueChangedAfterCommit,
} from './parking.waitlist.service';
import type { DrawListQuery, RunDrawBody } from './parking.waitlist.validation';

/**
 * Part 19.4 lottery draws (8.17; BR-19-56 … 58): run (`LOTTERY_V1`, result JSON stored as a `PARKING_RECORD` file), read (admin and the
 * participants' masked `/me` view), confirm (maker-checker, step-up on the route, ranks 1…k offered) and reject (entries stay WAITING). A draw is
 * the set of `parking_waitlist` rows carrying its `drawRef`; audit rows use entityType `parking_draw`, entityId = `drawRef`.
 */

/** Verification link sent with `parking.lottery_result` (module 16 `url` variable; the resident app route of 8.17). */
export const DRAW_LINK_BASE = 'https://my.societyapp.in/me/parking/draws/';

const drawRows = (societyId: number, drawRef: string, t?: Transaction, lock = false) =>
  ParkingWaitlist.findAll({
    where: { societyId, drawRef },
    order: [
      ['drawRank', 'ASC'],
      ['id', 'ASC'],
    ],
    transaction: t,
    ...(lock && t ? { lock: t.LOCK.UPDATE } : {}),
  });

/** Draw rows by URL key; 404 `DRAW_NOT_FOUND` when none (unknown key or other society). */
async function rowsOfKey(ctx: Ctx, drawKey: string, t?: Transaction, lock = false) {
  const ref = drawRefOf(drawKey);
  if (!ref) throw drawNotFound();
  const rows = await drawRows(societyIdOf(ctx), ref, t, lock);
  if (!rows.length) throw drawNotFound();
  return { ref, rows };
}

/** The 8.17 shape from the rows of one draw; `ownUnits` masks every other flat as `X-XXXX` (the `/me` variant). */
async function drawDto(
  societyId: number,
  rows: ParkingWaitlist[],
  t?: Transaction,
  ownUnits?: number[],
): Promise<DrawDto> {
  const first = rows[0]!;
  const labels = await unitLabels(
    societyId,
    rows.map(r => r.unitId),
    t,
  );
  const codes = await slotCodes(
    societyId,
    rows.map(r => r.drawSlotId),
    t,
  );
  const names = await userNames([first.drawnByUserId], t);
  const sorted = [...rows].sort((a, b) => (a.drawRank ?? 0) - (b.drawRank ?? 0) || a.id - b.id);
  return {
    drawRef: first.drawRef!,
    drawKey: drawKeyOf(first.drawRef!),
    algorithm: LOTTERY_ALGORITHM,
    seedText: first.drawSeed ?? '',
    snapshotHash: first.drawSnapshotHash ?? '',
    drawStatus: first.drawStatus as DrawStatus,
    drawnBy: first.drawnByUserId
      ? { id: first.drawnByUserId, name: names.get(first.drawnByUserId) ?? 'User' }
      : null,
    resultFileId: first.drawResultFileId,
    entries: sorted.map(r => ({
      entryId: r.id,
      unitLabel: ownUnits && !ownUnits.includes(r.unitId) ? MASKED_UNIT_LABEL : (labels.get(r.unitId) ?? ''),
      priorityGroup: r.priorityGroup,
      drawHash: r.drawHash ?? '',
      rank: r.drawRank ?? 0,
      slotCode: r.drawSlotId ? (codes.get(r.drawSlotId) ?? null) : null,
    })),
  };
}

/** `parking.lottery_result` to every participating flat (confirm and reject, BR-19-58). */
function notifyResult(
  t: Transaction,
  societyId: number,
  rows: ParkingWaitlist[],
  outcome: 'CONFIRMED' | 'REJECTED',
) {
  const first = rows[0]!;
  const key = drawKeyOf(first.drawRef!);
  notifyAfterCommit(
    t,
    NOTIFY.lotteryResult,
    [...new Set(rows.map(r => r.unitId))].map(unitId => ({ unitId, relation: 'ANY' as const })),
    {
      drawRef: first.drawRef,
      drawKey: key,
      vehicleClass: first.vehicleClass,
      slots: rows.filter(r => r.drawSlotId).length,
      entries: rows.length,
      outcome,
      link: `${DRAW_LINK_BASE}${key}`,
    },
    { societyId },
  );
}

// ------------------------------------------------------------------ BR-19-56 / BR-19-57 run
export async function runDraw(ctx: Ctx, body: RunDrawBody): Promise<DrawDto> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  // BR-19-57: the result file is stored before the rows that point at it; a rollback deletes it again (no orphan file)
  let storedFileId: number | null = null;
  try {
    return await drawTx(ctx, body, societyId, today, id => (storedFileId = id));
  } catch (err) {
    if (storedFileId !== null)
      await parkingPorts()
        .files.deleteForRetention(storedFileId)
        .catch(e =>
          logger.error({ err: e, fileId: storedFileId }, 'parking draw: orphan result file not deleted'),
        );
    throw err;
  }
}

function drawTx(
  ctx: Ctx,
  body: RunDrawBody,
  societyId: number,
  today: string,
  onStored: (fileId: number) => void,
): Promise<DrawDto> {
  return parkingTx(async t => {
    const slots = await ParkingSlot.findAll({
      where: { societyId, id: { [Op.in]: body.slotIds } },
      order: [['id', 'ASC']],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    const byId = new Map(slots.map(s => [s.id, s]));
    const bad: FieldError[] = [];
    for (const id of body.slotIds) {
      const s = byId.get(id);
      if (!s || s.status === 'ARCHIVED') {
        bad.push({ field: 'slotIds', message: ERR.slotNotFound, slotId: id });
        continue;
      }
      try {
        await assertSlotOfferable(societyId, s, body.vehicleClass, today, t);
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
        bad.push({ field: 'slotIds', message: err.code, slotId: id, slotCode: s.slotCode });
      }
    }
    if (bad.length) throw new UnprocessableError(ERR.drawSlotsInvalid, 'Some slots cannot be drawn', bad);

    const entries = await ParkingWaitlist.findAll({
      where: { societyId, vehicleClass: body.vehicleClass, status: 'WAITING' },
      order: [['id', 'ASC']],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    const pending = await ParkingWaitlist.findOne({
      where: { societyId, vehicleClass: body.vehicleClass, drawStatus: 'PENDING' },
      attributes: ['id', 'drawRef'],
      transaction: t,
    });
    if (pending)
      throw new ConflictError(
        ERR.drawPendingConfirmation,
        `Draw ${pending.drawRef} of this class awaits confirmation`,
      );
    if (!entries.length)
      throw new UnprocessableError(ERR.drawNoEntries, 'No flat is waiting for this vehicle class', [
        { field: 'vehicleClass', message: 'No waiting entries' },
      ]);

    const result = runLottery(
      body.seedText,
      entries.map(e => ({ entryId: e.id, priorityGroup: e.priorityGroup })),
      body.slotIds,
    );
    const drawRef = await nextParkingNo(societyId, NUMBER_SERIES.lottery, t);
    const drawKey = drawKeyOf(drawRef);
    const at = now();
    const codeOf = (id: number | null) => (id ? (byId.get(id)?.slotCode ?? null) : null);
    const file = {
      drawRef,
      drawKey,
      algorithm: result.algorithm,
      seedText: result.seedText,
      snapshotHash: result.snapshotHash,
      vehicleClass: body.vehicleClass,
      drawnAt: at.toISOString(),
      slots: body.slotIds.map(id => ({ slotId: id, slotCode: codeOf(id) })),
      entries: result.entries.map(e => ({
        entryId: e.entryId,
        unitLabel: MASKED_UNIT_LABEL,
        priorityGroup: e.priorityGroup,
        drawHash: e.drawHash,
        rank: e.rank,
        slotCode: codeOf(e.slotId),
      })),
    };
    const { fileId } = await parkingPorts().files.storeSystemFile({
      societyId,
      name: `${drawKey}.json`,
      content: Buffer.from(JSON.stringify(file, null, 2), 'utf8'),
      contentType: 'application/json',
      ownerUserId: userIdOf(ctx),
    });
    onStored(fileId);
    const rowOf = new Map(entries.map(e => [e.id, e]));
    for (const r of result.entries) {
      const e = rowOf.get(r.entryId)!;
      await e.update(
        {
          drawRef,
          drawSeed: result.seedText,
          drawAlgorithm: result.algorithm,
          drawSnapshotHash: result.snapshotHash,
          drawHash: r.drawHash,
          drawRank: r.rank,
          drawSlotId: r.slotId,
          drawStatus: 'PENDING',
          drawnByUserId: userIdOf(ctx),
          drawnAt: at,
          drawResultFileId: fileId,
          drawDecidedBy: null,
          drawDecidedAt: null,
          drawRejectReason: null,
          version: e.version + 1,
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
    }
    const rows = await drawRows(societyId, drawRef, t);
    const dto = await drawDto(societyId, rows, t);
    await auditParking(ctx, t, {
      action: AUDIT.drawRun,
      entityType: ENTITY.draw,
      entityId: drawRef,
      entityLabel: drawRef,
      after: dto,
    });
    const approvers = (await membersWith(societyId, PERM.slotsApprove)).filter(u => u !== userIdOf(ctx));
    notifyAfterCommit(
      t,
      NOTIFY.lotteryPending,
      approvers,
      {
        drawRef,
        drawKey,
        vehicleClass: body.vehicleClass,
        slots: body.slotIds.length,
        entries: entries.length,
      },
      { societyId },
    );
    queueChangedAfterCommit(t, societyId, body.vehicleClass, []);
    return dto;
  });
}

// ------------------------------------------------------------------ 8.17 read
export async function getDraw(ctx: Ctx, drawKey: string, scope: 'admin' | 'me'): Promise<DrawDto> {
  const societyId = societyIdOf(ctx);
  const { rows } = await rowsOfKey(ctx, drawKey);
  if (scope === 'admin') return drawDto(societyId, rows);
  const own = ctx.unitIds ?? [];
  if (!rows.some(r => own.includes(r.unitId))) throw drawNotFound();
  return drawDto(societyId, rows, undefined, own);
}

// ------------------------------------------------------------------ draws list (deviation: not in 8.17; section 11.1 "draws list")
/**
 * Every draw still carried by `parking_waitlist` rows, newest first (`drawnAt`, then `drawRef`). A rejected draw whose entries were drawn
 * again carries the new `drawRef` on those rows (7.6 keeps one draw per row), so it leaves this list; its audit rows and result file stay.
 */
export async function listDraws(
  ctx: Ctx,
  q: DrawListQuery,
): Promise<{ data: DrawSummaryDto[]; pagination: PageMeta }> {
  const societyId = societyIdOf(ctx);
  const and = ['societyId = :societyId', 'drawRef IS NOT NULL'];
  const rep: Record<string, unknown> = { societyId };
  if (q.vehicleClass) {
    and.push('vehicleClass = :vehicleClass');
    rep.vehicleClass = q.vehicleClass;
  }
  if (q.status) {
    and.push('drawStatus IN (:status)');
    rep.status = q.status;
  }
  const where = and.join(' AND ');
  const [{ n }] = (await sequelize.query<{ n: number }>(
    `SELECT COUNT(DISTINCT drawRef) AS n FROM parking_waitlist WHERE ${where}`,
    { replacements: rep, type: QueryTypes.SELECT },
  )) as [{ n: number }];
  type Row = {
    drawRef: string;
    vehicleClass: VehicleClass;
    drawStatus: DrawStatus;
    seedText: string | null;
    snapshotHash: string | null;
    drawnBy: number | null;
    drawnAt: Date | string | null;
    decidedBy: number | null;
    decidedAt: Date | string | null;
    resultFileId: number | null;
    entryCount: number;
    slotCount: number;
  };
  const rows = await sequelize.query<Row>(
    `SELECT drawRef, MIN(vehicleClass) AS vehicleClass, MIN(drawStatus) AS drawStatus, MIN(drawSeed) AS seedText,
        MIN(drawSnapshotHash) AS snapshotHash, MIN(drawnByUserId) AS drawnBy, MIN(drawnAt) AS drawnAt,
        MIN(drawDecidedBy) AS decidedBy, MIN(drawDecidedAt) AS decidedAt, MIN(drawResultFileId) AS resultFileId,
        COUNT(*) AS entryCount, SUM(drawSlotId IS NOT NULL) AS slotCount
      FROM parking_waitlist WHERE ${where}
      GROUP BY drawRef ORDER BY MIN(drawnAt) DESC, drawRef DESC LIMIT :limit OFFSET :offset`,
    { replacements: { ...rep, limit: q.limit, offset: (q.page - 1) * q.limit }, type: QueryTypes.SELECT },
  );
  const names = await userNames(rows.flatMap(r => [r.drawnBy, r.decidedBy]));
  const who = (id: number | null) => (id ? { id: Number(id), name: names.get(Number(id)) ?? 'User' } : null);
  const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);
  const data: DrawSummaryDto[] = rows.map(r => ({
    drawRef: r.drawRef,
    drawKey: drawKeyOf(r.drawRef),
    algorithm: LOTTERY_ALGORITHM,
    seedText: r.seedText ?? '',
    snapshotHash: r.snapshotHash ?? '',
    drawStatus: r.drawStatus,
    drawnBy: who(r.drawnBy),
    resultFileId: r.resultFileId === null ? null : Number(r.resultFileId),
    vehicleClass: r.vehicleClass,
    drawnAt: iso(r.drawnAt),
    decidedAt: iso(r.decidedAt),
    decidedBy: who(r.decidedBy),
    entryCount: Number(r.entryCount),
    slotCount: Number(r.slotCount),
  }));
  return { data, pagination: pageMeta(q.page, q.limit, Number(n)) };
}

// ------------------------------------------------------------------ BR-19-58 confirm and reject
export async function confirmDraw(ctx: Ctx, drawKey: string): Promise<DrawDto> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const { ref } = await rowsOfKey(ctx, drawKey);
  return parkingTx(async t => {
    const pre = await drawRows(societyId, ref, t);
    const slotIds = [...new Set(pre.map(r => r.drawSlotId).filter((x): x is number => !!x))];
    const slots = await ParkingSlot.findAll({
      where: { societyId, id: { [Op.in]: slotIds.length ? slotIds : [0] } },
      order: [['id', 'ASC']],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    const byId = new Map(slots.map(s => [s.id, s]));
    const rows = await drawRows(societyId, ref, t, true);
    if (!rows.length) throw drawNotFound();
    drawMachine.assert(rows[0]!.drawStatus as DrawStatus, 'CONFIRM');
    if (rows[0]!.drawnByUserId) assertMakerChecker(ctx, rows[0]!.drawnByUserId);
    const vehicleClass = rows[0]!.vehicleClass as VehicleClass;
    const ranked = rows.filter(r => r.drawSlotId).sort((a, b) => a.drawRank! - b.drawRank!);
    for (const r of ranked) {
      const s = byId.get(r.drawSlotId!);
      try {
        if (!s || s.status === 'ARCHIVED') throw new ConflictError(ERR.slotNotFound, 'gone');
        await assertSlotOfferable(societyId, s, vehicleClass, today, t);
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
        const code = s?.slotCode ?? String(r.drawSlotId);
        throw new AppError(
          409,
          ERR.slotAlreadyAllotted,
          `Slot ${code} is no longer free; reject this draw and run it again`,
          [{ field: 'slotIds', message: err.code, slotId: r.drawSlotId!, slotCode: code }],
        );
      }
    }
    const at = now();
    for (const r of rows)
      await r.update(
        {
          drawStatus: 'CONFIRMED',
          drawDecidedBy: userIdOf(ctx),
          drawDecidedAt: at,
          version: r.version + 1,
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
    await auditParking(ctx, t, {
      action: AUDIT.drawConfirmed,
      entityType: ENTITY.draw,
      entityId: ref,
      entityLabel: ref,
      before: { drawStatus: 'PENDING' },
      after: {
        drawStatus: 'CONFIRMED',
        offers: ranked.map(r => ({
          entryId: r.id,
          rank: r.drawRank,
          slotId: r.drawSlotId,
          status: r.status,
        })),
      },
    });
    const acceptDays = (await parkingSettings(societyId)).offerAcceptDays;
    // ranks 1…k still WAITING take their slot; a slot whose entry left the queue meanwhile goes to the next WAITING rank (BR-19-55)
    const orphaned: ParkingSlot[] = [];
    for (const r of ranked) {
      const s = byId.get(r.drawSlotId!)!;
      if (r.status === 'WAITING') await makeOffer(ctx, r, s, 'DRAW', t, { acceptDays });
      else orphaned.push(s);
    }
    for (const s of orphaned)
      await offerNextRank(
        ctx,
        { drawRef: ref, drawStatus: 'CONFIRMED', offerSource: 'DRAW', vehicleClass },
        s,
        t,
      );
    notifyResult(t, societyId, rows, 'CONFIRMED');
    queueChangedAfterCommit(
      t,
      societyId,
      vehicleClass,
      rows.map(r => r.unitId),
    );
    return drawDto(societyId, await drawRows(societyId, ref, t), t);
  });
}

export async function rejectDraw(ctx: Ctx, drawKey: string, reason: string): Promise<DrawDto> {
  const societyId = societyIdOf(ctx);
  const { ref } = await rowsOfKey(ctx, drawKey);
  return parkingTx(async t => {
    const rows = await drawRows(societyId, ref, t, true);
    if (!rows.length) throw drawNotFound();
    drawMachine.assert(rows[0]!.drawStatus as DrawStatus, 'REJECT');
    const result = await drawDto(societyId, rows, t);
    const at = now();
    for (const r of rows)
      await r.update(
        {
          drawStatus: 'REJECTED',
          drawDecidedBy: userIdOf(ctx),
          drawDecidedAt: at,
          drawRejectReason: reason,
          version: r.version + 1,
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
    await auditParking(ctx, t, {
      action: AUDIT.drawRejected,
      entityType: ENTITY.draw,
      entityId: ref,
      entityLabel: ref,
      before: { ...result, drawStatus: 'PENDING' },
      after: { drawStatus: 'REJECTED' },
      reason,
    });
    notifyResult(t, societyId, rows, 'REJECTED');
    queueChangedAfterCommit(
      t,
      societyId,
      rows[0]!.vehicleClass as VehicleClass,
      rows.map(r => r.unitId),
    );
    return { ...result, drawStatus: 'REJECTED' };
  });
}
