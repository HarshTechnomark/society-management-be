import { Op, QueryTypes, type Transaction } from 'sequelize';
import { SlotAllotment, sequelize } from '../../models';
import type { Ctx } from '../../types/context';
import { ConflictError, UnprocessableError } from '../../utils/errors';
import { pageMeta, type PageMeta } from '../../utils/pagination';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AUDIT,
  ENT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  HOLDER_TENURES,
  LIMITS,
  OPEN_ALLOTMENT_STATUSES,
  REF_TYPE,
} from './parking.constants';
import { allotmentDto, allotmentDtos } from './parking.dto';
import { lifecycle } from './parking.lifecycle';
import { parkingPorts } from './parking.ports';
import { assertCharge, assertTransferDate, endOutcome, rentalProblem } from './parking.rules';
import {
  allotmentNotFound,
  assertEligibleUnit,
  assertSlotFree,
  auditParking,
  checkVersion,
  lockAllotment,
  lockSlot,
  lockSlots,
  lockUnit,
  parkingTx,
  reasonRequired,
  slotsChangedAfterCommit,
  snapshot,
  societyIdOf,
  todayOf,
  touchReports,
  unitChangedAfterCommit,
  unitLabels,
  userIdOf,
  vehiclesChangedAfterCommit,
} from './parking.shared';
import { allotmentMachine, invalidState } from './parking.state';
import { addDaysYmd } from './parking.time';
import type { AllotmentDto, RaisedInvoice } from './parking.types';
import { endAllotment } from './parking.allotments.core';
import type {
  AllotmentCreateBody,
  AllotmentListQuery,
  AllotmentPatchBody,
  AllotmentSwapBody,
  AllotmentTransferBody,
} from './parking.allotments.validation';

/**
 * Part 19.1 allotments (spec 8.6 to 8.9, BR-19-10 … BR-19-18). Lock order everywhere: `parkingTx` → unit(s) ascending → slot row(s) ascending →
 * allotment rows ascending (BR-19-12 / BR-19-17). Creation goes through `lifecycle.createHolderAllotment` (the same code part 19.4 calls).
 */

/** Reads an allotment of the society without a lock (404 `ALLOTMENT_NOT_FOUND`); used to learn the slot before locking in order. */
async function peek(societyId: number, id: number, t?: Transaction): Promise<SlotAllotment> {
  const a = await SlotAllotment.findOne({ where: { id, societyId }, transaction: t });
  if (!a) throw allotmentNotFound();
  return a;
}
/** Guest allotments are guest sessions (8.25, part 19.3): the 8.8 / 8.9 actions refuse them. */
function assertNotGuest(a: SlotAllotment, action: string): void {
  if (a.tenure === 'GUEST') throw invalidState('allotment', a.status, action);
}
const chargeFieldsSent = (b: {
  chargeMode?: unknown;
  monthlyChargePaise?: unknown;
  oneTimeChargePaise?: unknown;
}) => b.chargeMode !== undefined || b.monthlyChargePaise !== undefined || b.oneTimeChargePaise !== undefined;

// ------------------------------------------------------------------ 8.6 list and detail
export async function listAllotments(
  ctx: Ctx,
  q: AllotmentListQuery,
): Promise<{ items: AllotmentDto[]; pagination: PageMeta }> {
  const sid = societyIdOf(ctx);
  const and = ['a.societyId = :sid', 'a.status IN (:status)', 'a.tenure IN (:tenure)'];
  const rep: Record<string, unknown> = {
    sid,
    status: q.status ?? ['SCHEDULED', 'ACTIVE'],
    tenure: q.tenure ?? ['OWNED', 'SOCIETY_ALLOTTED', 'RENTED'],
  };
  for (const k of ['slotId', 'unitId', 'chargeMode'] as const)
    if (q[k] !== undefined) {
      and.push(`a.${k} = :${k}`);
      rep[k] = q[k];
    }
  if (q.vehicleClass) {
    and.push('s.vehicleClass = :vehicleClass');
    rep.vehicleClass = q.vehicleClass;
  }
  if (q.activeOn) {
    and.push('a.fromDate <= :activeOn AND (a.toDate IS NULL OR a.toDate >= :activeOn)');
    rep.activeOn = q.activeOn;
  }
  const where = and.join(' AND ');
  const from =
    'FROM slot_allotments a JOIN parking_slots s ON s.id = a.slotId LEFT JOIN units u ON u.id = a.unitId';
  const dir = q.sortOrder === 'asc' ? 'ASC' : 'DESC';
  const order = {
    fromDate: 'a.fromDate',
    slotCode: 's.slotCode',
    unitLabel: 'u.label',
    createdAt: 'a.createdAt',
  }[q.sortBy];
  const [{ n }] = (await sequelize.query<{ n: number }>(`SELECT COUNT(*) AS n ${from} WHERE ${where}`, {
    replacements: rep,
    type: QueryTypes.SELECT,
  })) as [{ n: number }];
  const ids = await sequelize.query<{ id: number }>(
    `SELECT a.id ${from} WHERE ${where} ORDER BY ${order} ${dir}, a.id ${dir} LIMIT :limit OFFSET :offset`,
    { replacements: { ...rep, limit: q.limit, offset: (q.page - 1) * q.limit }, type: QueryTypes.SELECT },
  );
  const rows = await SlotAllotment.findAll({
    where: { societyId: sid, id: { [Op.in]: ids.map(r => r.id) } },
  });
  const byId = new Map(rows.map(r => [r.id, r]));
  const items = await allotmentDtos(sid, ids.map(r => byId.get(Number(r.id))!).filter(Boolean));
  return { items, pagination: pageMeta(q.page, q.limit, Number(n)) };
}

export interface AllotmentDetailDto extends AllotmentDto {
  rentals: AllotmentDto[];
  previous: { id: number; unitLabel: string | null } | null;
  invoices: { invoiceId: number; invoiceNo: string; totalPaise: number; status: string }[];
}
export async function getAllotment(ctx: Ctx, id: number): Promise<AllotmentDetailDto> {
  const sid = societyIdOf(ctx);
  const a = await peek(sid, id);
  const rentals = await SlotAllotment.findAll({
    where: { societyId: sid, parentAllotmentId: id },
    order: [
      ['fromDate', 'DESC'],
      ['id', 'DESC'],
    ],
  });
  const prev = a.previousAllotmentId
    ? await SlotAllotment.findOne({ where: { societyId: sid, id: a.previousAllotmentId } })
    : null;
  const labels = await unitLabels(sid, [prev?.unitId]);
  const money = parkingPorts().money;
  const invoices = [
    ...(await money.invoicesFor(sid, REF_TYPE.allotment, [id], LIMITS.invoicesShown)),
    ...(await money.invoicesFor(sid, REF_TYPE.allotmentEv, [id], LIMITS.invoicesShown)),
  ]
    .sort((x, y) => y.invoiceId - x.invoiceId)
    .slice(0, LIMITS.invoicesShown)
    .map(i => ({
      invoiceId: i.invoiceId,
      invoiceNo: i.invoiceNo,
      totalPaise: i.totalPaise,
      status: i.status,
    }));
  return {
    ...(await allotmentDto(sid, a)),
    rentals: await allotmentDtos(sid, rentals),
    previous: prev
      ? { id: prev.id, unitLabel: prev.unitId ? (labels.get(prev.unitId) ?? null) : null }
      : null,
    invoices,
  };
}

// ------------------------------------------------------------------ 8.7 create
export async function createAllotment(
  ctx: Ctx,
  b: AllotmentCreateBody,
): Promise<AllotmentDto & { invoices: RaisedInvoice[] }> {
  const sid = societyIdOf(ctx);
  if (b.tenure === 'RENTED') await entitlements.assertFeature(ctx, ENT.swapRental as never);
  if (chargeFieldsSent(b)) await entitlements.assertFeature(ctx, ENT.charges as never);
  return parkingTx(async t => {
    const unit = await lockUnit(sid, b.unitId, t);
    assertEligibleUnit(unit);
    await lockSlot(sid, b.slotId, t);
    const out = await lifecycle.createHolderAllotment(
      ctx,
      {
        slotId: b.slotId,
        unitId: b.unitId,
        tenure: b.tenure,
        parentAllotmentId: b.parentAllotmentId ?? null,
        fromDate: b.fromDate,
        toDate: b.toDate ?? null,
        source: b.source,
        chargeMode: b.chargeMode,
        monthlyChargePaise: b.monthlyChargePaise,
        oneTimeChargePaise: b.oneTimeChargePaise,
        documentFileId: b.documentFileId ?? null,
        reason: b.reason ?? null,
      },
      t,
    );
    return { ...out.allotment, invoices: out.invoices };
  });
}

// ------------------------------------------------------------------ 8.8 patch, end, cancel
export async function patchAllotment(ctx: Ctx, id: number, b: AllotmentPatchBody): Promise<AllotmentDto> {
  const sid = societyIdOf(ctx);
  if (b.chargeMode !== undefined || b.monthlyChargePaise !== undefined)
    await entitlements.assertFeature(ctx, ENT.charges as never);
  const today = todayOf(ctx);
  return parkingTx(async t => {
    const p = await peek(sid, id, t);
    const slot = await lockSlot(sid, p.slotId, t, { allowArchived: true });
    const a = await lockAllotment(sid, id, t, b.version);
    assertNotGuest(a, 'EDIT');
    allotmentMachine.assert(a.status, 'EDIT');
    const before = snapshot(a);
    const patch: Partial<SlotAllotment> = {};
    // BR-19-19
    if (b.chargeMode !== undefined || b.monthlyChargePaise !== undefined) {
      const mode = b.chargeMode ?? a.chargeMode;
      const monthly = b.monthlyChargePaise ?? Number(a.monthlyChargePaise);
      assertCharge(mode, monthly);
      Object.assign(patch, { chargeMode: mode, monthlyChargePaise: monthly });
    }
    // BR-19-3
    if (b.reason !== undefined) {
      if (slot.slotUsage === 'DIFFERENTLY_ABLED' && !b.reason) throw reasonRequired('reason');
      patch.reason = b.reason;
    }
    if (b.documentFileId !== undefined && b.documentFileId !== a.documentFileId) {
      if (b.documentFileId)
        await parkingPorts().files.link(
          ctx,
          [b.documentFileId],
          'slot_allotment',
          a.id,
          FILE_PURPOSE.record,
          t,
        );
      else if (a.tenure === 'OWNED' && a.source !== 'MIGRATION')
        throw new UnprocessableError(ERR.documentRequired, 'An owned slot keeps its document', [
          { field: 'documentFileId', message: 'Document required' },
        ]);
      patch.documentFileId = b.documentFileId;
    }
    if (Object.keys(patch).length)
      await a.update({ ...patch, version: a.version + 1, updatedBy: userIdOf(ctx) }, { transaction: t });
    // toDate: shortening follows the end rules (BR-19-15), extending re-checks BR-19-12 (and BR-19-14 for a rental)
    if (b.toDate !== undefined && b.toDate !== a.toDate) {
      const shorter = b.toDate !== null && (a.toDate === null || b.toDate < a.toDate);
      if (shorter) {
        endOutcome(a.fromDate, b.toDate!, today);
        await endAllotment(ctx, a, b.toDate!, a.endReason ?? 'RELEASED', t, { audit: '', notify: true });
        if (a.status === 'ACTIVE' || a.status === 'SCHEDULED')
          await a.update(
            { endReason: (before?.endReason ?? null) as SlotAllotment['endReason'] },
            { transaction: t },
          );
      } else {
        if (b.toDate !== null) endOutcome(a.fromDate, b.toDate, today);
        if (a.parentAllotmentId) {
          const parent = await lockAllotment(sid, a.parentAllotmentId, t);
          const problem = rentalProblem(parent, {
            slotId: a.slotId,
            unitId: a.unitId!,
            fromDate: a.fromDate,
            toDate: b.toDate,
          });
          if (problem)
            throw new UnprocessableError(problem, 'The rental must stay inside its parent allotment', [
              { field: 'toDate', message: problem },
            ]);
        }
        await assertSlotFree(sid, a.slotId, { ...a.get({ plain: true }), toDate: b.toDate }, t, [a.id]);
        await a.update(
          {
            toDate: b.toDate,
            endReason: null,
            endedAt: null,
            endedBy: null,
            version: a.version + 1,
            updatedBy: userIdOf(ctx),
          },
          { transaction: t },
        );
      }
    }
    await auditParking(ctx, t, {
      action: AUDIT.allotmentUpdated,
      entityType: ENTITY.allotment,
      entityId: a.id,
      before,
      after: snapshot(a),
    });
    unitChangedAfterCommit(t, a.unitId);
    slotsChangedAfterCommit(t, sid, [a.slotId]);
    vehiclesChangedAfterCommit(t, sid);
    touchReports(t, sid);
    return allotmentDto(sid, a, t);
  });
}

export async function endAllotmentById(
  ctx: Ctx,
  id: number,
  b: { version: number; toDate: string; endReason: 'RELEASED' | 'REVOKED'; endNote?: string | null },
): Promise<AllotmentDto> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  return parkingTx(async t => {
    const p = await peek(sid, id, t);
    await lockSlot(sid, p.slotId, t, { allowArchived: true });
    const a = await lockAllotment(sid, id, t, b.version);
    assertNotGuest(a, 'END');
    if (a.status !== 'ACTIVE' && a.status !== 'SCHEDULED') throw invalidState('allotment', a.status, 'END');
    endOutcome(a.fromDate, b.toDate, today);
    await endAllotment(ctx, a, b.toDate, b.endReason, t, { endNote: b.endNote ?? null });
    return allotmentDto(sid, a, t);
  });
}

export async function cancelAllotment(
  ctx: Ctx,
  id: number,
  b: { version: number; endNote?: string | null },
): Promise<AllotmentDto> {
  const sid = societyIdOf(ctx);
  return parkingTx(async t => {
    const p = await peek(sid, id, t);
    await lockSlot(sid, p.slotId, t, { allowArchived: true });
    const a = await lockAllotment(sid, id, t, b.version);
    assertNotGuest(a, 'CANCEL');
    const status = allotmentMachine.assert(a.status, 'CANCEL');
    const before = snapshot(a);
    await a.update(
      {
        status,
        endReason: 'CANCELLED',
        endNote: b.endNote ?? null,
        endedAt: new Date(),
        endedBy: userIdOf(ctx),
        version: a.version + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await auditParking(ctx, t, {
      action: AUDIT.allotmentCancelled,
      entityType: ENTITY.allotment,
      entityId: a.id,
      before,
      after: snapshot(a),
    });
    // BR-19-14: the children of a cancelled parent are cancelled too
    const children = await SlotAllotment.findAll({
      where: { societyId: sid, parentAllotmentId: a.id, status: { [Op.in]: [...OPEN_ALLOTMENT_STATUSES] } },
      transaction: t,
      lock: t.LOCK.UPDATE,
      order: [['id', 'ASC']],
    });
    for (const c of children) {
      const cb = snapshot(c);
      await c.update(
        {
          status: allotmentMachine.assert(c.status, 'CANCEL'),
          endReason: 'PARENT_ENDED',
          endedAt: new Date(),
          endedBy: userIdOf(ctx),
          version: c.version + 1,
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
      await auditParking(ctx, t, {
        action: AUDIT.allotmentCancelled,
        entityType: ENTITY.allotment,
        entityId: c.id,
        before: cb,
        after: snapshot(c),
        reason: 'PARENT_ENDED',
      });
      unitChangedAfterCommit(t, c.unitId);
    }
    unitChangedAfterCommit(t, a.unitId);
    slotsChangedAfterCommit(t, sid, [a.slotId]);
    vehiclesChangedAfterCommit(t, sid);
    touchReports(t, sid);
    return allotmentDto(sid, a, t);
  });
}

// ------------------------------------------------------------------ 8.9 transfer and swap
/** The open RENTED children of a holder allotment (BR-19-17 `ALLOTMENT_HAS_RENTAL`). */
const openRentals = (societyId: number, id: number, t: Transaction) =>
  SlotAllotment.count({
    where: { societyId, parentAllotmentId: id, status: { [Op.in]: [...OPEN_ALLOTMENT_STATUSES] } },
    transaction: t,
  });
const sameUnit = () =>
  new UnprocessableError(ERR.unitNotEligible, 'Choose another flat', [
    { field: 'toUnitId', message: 'The allotment already belongs to this flat' },
  ]);

export async function transferAllotment(
  ctx: Ctx,
  id: number,
  b: AllotmentTransferBody,
): Promise<{ ended: AllotmentDto; created: AllotmentDto }> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  return parkingTx(async t => {
    const target = await lockUnit(sid, b.toUnitId, t);
    assertEligibleUnit(target, 'toUnitId');
    const p = await peek(sid, id, t);
    await lockSlot(sid, p.slotId, t, { allowArchived: true });
    const a = await lockAllotment(sid, id, t, b.version);
    if (a.status !== 'ACTIVE' || !HOLDER_TENURES.includes(a.tenure))
      throw invalidState('allotment', a.status, 'TRANSFER');
    if (a.unitId === b.toUnitId) throw sameUnit();
    assertTransferDate(b.transferDate, a.fromDate, today);
    if (a.toDate !== null && b.transferDate > a.toDate)
      throw new UnprocessableError(
        ERR.allotmentDatesInvalid,
        'The transfer date is after the allotment ends',
        [{ field: 'transferDate', message: 'After the end date' }],
      );
    const originalTo = a.toDate;
    await endAllotment(ctx, a, addDaysYmd(b.transferDate, -1), 'TRANSFERRED', t, {
      endNote: b.endNote ?? null,
    });
    const created = await lifecycle.createHolderAllotment(
      ctx,
      {
        slotId: a.slotId,
        unitId: b.toUnitId,
        tenure: a.tenure as 'OWNED' | 'SOCIETY_ALLOTTED',
        previousAllotmentId: a.id,
        fromDate: b.transferDate,
        toDate: originalTo,
        source: 'TRANSFER',
        chargeMode: a.chargeMode,
        monthlyChargePaise: Number(a.monthlyChargePaise),
        oneTimeChargePaise: 0,
        documentFileId: a.documentFileId,
        reason: a.reason,
      },
      t,
    );
    await auditParking(ctx, t, {
      action: AUDIT.allotmentTransferred,
      entityType: ENTITY.allotment,
      entityId: a.id,
      after: {
        endedAllotmentId: a.id,
        createdAllotmentId: created.allotment.id,
        transferDate: b.transferDate,
      },
    });
    return { ended: await allotmentDto(sid, a, t), created: created.allotment };
  });
}

export async function swapAllotments(
  ctx: Ctx,
  b: AllotmentSwapBody,
): Promise<{ ended: AllotmentDto[]; created: AllotmentDto[] }> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  return parkingTx(async t => {
    const pa = await peek(sid, b.a.allotmentId, t);
    const pb = await peek(sid, b.b.allotmentId, t);
    // BR-19-17 lock order: units ascending, slots ascending, allotments ascending; versions checked on every row before any write
    for (const u of [...new Set([pa.unitId, pb.unitId].filter((x): x is number => !!x))].sort(
      (x, y) => x - y,
    ))
      await lockUnit(sid, u, t);
    const slots = await lockSlots(sid, [pa.slotId, pb.slotId], t);
    const sides = [b.a, b.b].sort((x, y) => x.allotmentId - y.allotmentId);
    const locked = new Map<number, SlotAllotment>();
    for (const s of sides) locked.set(s.allotmentId, await lockAllotment(sid, s.allotmentId, t));
    for (const s of sides) checkVersion(locked.get(s.allotmentId)!, s.version);
    const A = locked.get(b.a.allotmentId)!;
    const B = locked.get(b.b.allotmentId)!;
    for (const x of [A, B])
      if (x.status !== 'ACTIVE' || !HOLDER_TENURES.includes(x.tenure) || x.parentAllotmentId !== null)
        throw invalidState('allotment', x.status, 'SWAP');
    if (A.unitId === B.unitId)
      throw new UnprocessableError(ERR.unitNotEligible, 'Both allotments belong to the same flat', [
        { field: 'b.allotmentId', message: 'Choose an allotment of another flat' },
      ]);
    if (slots.get(A.slotId)!.vehicleClass !== slots.get(B.slotId)!.vehicleClass)
      throw new UnprocessableError(ERR.slotClassMismatch, 'Both slots must be of the same vehicle class', [
        { field: 'b.allotmentId', message: 'Different vehicle class' },
      ]);
    for (const x of [A, B])
      if (await openRentals(sid, x.id, t))
        throw new ConflictError(ERR.allotmentHasRental, 'End the rental of this slot before swapping');
    for (const x of [A, B]) {
      assertTransferDate(b.swapDate, x.fromDate, today);
      if (x.toDate !== null && b.swapDate > x.toDate)
        throw new UnprocessableError(ERR.allotmentDatesInvalid, 'The swap date is after an allotment ends', [
          { field: 'swapDate', message: 'After the end date' },
        ]);
    }
    const orig = new Map([A, B].map(x => [x.id, { ...x.get({ plain: true }) }]));
    for (const x of [A, B])
      await endAllotment(ctx, x, addDaysYmd(b.swapDate, -1), 'SWAPPED', t, { audit: AUDIT.allotmentSwapped });
    const created: AllotmentDto[] = [];
    for (const [mine, other] of [
      [A, B],
      [B, A],
    ] as const) {
      const o = orig.get(mine.id)!;
      const c = await lifecycle.createHolderAllotment(
        ctx,
        {
          slotId: other.slotId,
          unitId: mine.unitId!,
          tenure: mine.tenure as 'OWNED' | 'SOCIETY_ALLOTTED',
          previousAllotmentId: mine.id,
          fromDate: b.swapDate,
          toDate: o.toDate,
          source: 'SWAP',
          chargeMode: mine.chargeMode,
          monthlyChargePaise: Number(mine.monthlyChargePaise),
          oneTimeChargePaise: 0,
          documentFileId: mine.documentFileId,
          reason: mine.reason,
        },
        t,
      );
      created.push(c.allotment);
    }
    return { ended: [await allotmentDto(sid, A, t), await allotmentDto(sid, B, t)], created };
  });
}
