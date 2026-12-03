import { Op, type Transaction } from 'sequelize';
import { ParkingSlot, SlotAllotment, Unit } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { ConflictError, UnprocessableError, ValidationError } from '../../utils/errors';
import { residents } from '../residents/residents.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  ALLOTTABLE_USAGES,
  AUDIT,
  CHARGE_HEAD,
  ENT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  LIMITS,
  NOTIFY,
  OPEN_ALLOTMENT_STATUSES,
  REF_TYPE,
  type EndReason,
} from './parking.constants';
import { allotmentDto } from './parking.dto';
import type { CreateHolderAllotmentInput } from './parking.lifecycle';
import { parkingPorts } from './parking.ports';
import {
  activationCharge,
  assertAllotmentDates,
  assertCharge,
  defaultCharge,
  rentalProblem,
  statusOnCreate,
} from './parking.rules';
import {
  assertEligibleUnit,
  assertSlotFree,
  auditParking,
  billingSettings,
  lockAllotment,
  lockSlot,
  notifyAfterCommit,
  parkingSettings,
  reasonRequired,
  recomputePriorityGroups,
  slotOnOffer,
  slotsChangedAfterCommit,
  snapshot,
  societyIdOf,
  todayOf,
  touchReports,
  unitChangedAfterCommit,
  unitLabels,
  unitNotFound,
  userIdOf,
  vehiclesChangedAfterCommit,
} from './parking.shared';
import { allotmentMachine } from './parking.state';
import { addDaysYmd } from './parking.time';
import type { AllotmentDto, RaisedInvoice } from './parking.types';

/**
 * Part 19.1 allotment core shared by the routes, the jobs and part 19.4 (through `lifecycle.createHolderAllotment`). Every function runs in the
 * caller's transaction and assumes the caller holds the locks in the BR-19-12 order (unit, then slot rows ascending, then allotment rows).
 */

/** Sources whose allotment carries over the document of the allotment it replaces (no new upload, no `files.link`). */
const CARRY_SOURCES = new Set(['TRANSFER', 'SWAP']);
/** Sources exempt from the BR-19-13 document rule (MIGRATION by the spec; TRANSFER / SWAP carry the old row's document; WAITLIST is never OWNED). */
const NO_DOC_SOURCES = new Set(['MIGRATION', 'TRANSFER', 'SWAP', 'WAITLIST']);

const ownerMismatch = () =>
  new UnprocessableError(
    ERR.parkingUnitOwnerMismatch,
    'The owner of this parking unit does not own the flat on the start date',
    [{ field: 'unitId', message: 'Owner mismatch' }],
  );

/** Notification data of the `parking.allotment_*` templates (no `toDate` key when open-ended). */
export function allotNotifyData(
  a: SlotAllotment,
  slotCode: string,
  unitLabel: string,
): Record<string, unknown> {
  return {
    allotmentId: a.id,
    unitLabel,
    slotCode,
    tenure: a.tenure,
    fromDate: a.fromDate,
    ...(a.toDate ? { toDate: a.toDate } : {}),
    monthlyChargePaise: Number(a.monthlyChargePaise),
  };
}

/** BR-19-13: a resident who is OWNER / CO_OWNER of both the flat and the PARKING_ONLY unit on `date`. */
async function assertParkingUnitOwner(
  societyId: number,
  flatId: number,
  parkingUnitId: number,
  date: string,
): Promise<void> {
  const rel = { relation: ['OWNER', 'CO_OWNER'] as never, date };
  const flat = new Set((await residents.listForUnit(societyId, flatId, rel)).map(l => l.residentId));
  const pu = await residents.listForUnit(societyId, parkingUnitId, rel);
  if (!pu.some(l => flat.has(l.residentId))) throw ownerMismatch();
}

/**
 * BR-19-20 / BR-19-21 money of one allotment through module 11 (`createAdHoc`, head `PARKING`); a module 11 error passes through and rolls the
 * caller's transaction back. Writes `lastBilledMonth` / `oneTimeInvoiceId` and the `parking.allotment.charged` audit rows in `t`.
 */
export async function raiseActivationCharge(
  ctx: Ctx,
  a: SlotAllotment,
  t: Transaction,
): Promise<RaisedInvoice | null> {
  const sid = societyIdOf(ctx);
  if (a.chargeMode !== 'MONTHLY_ADHOC' || a.status !== 'ACTIVE') return null;
  const billing = await billingSettings(sid);
  const due = activationCharge(Number(a.monthlyChargePaise), a.fromDate, billing.billingDay);
  if (!due || (a.lastBilledMonth !== null && a.lastBilledMonth >= due.month)) return null;
  let raised: RaisedInvoice | null = null;
  if (due.amountPaise > 0)
    raised = await parkingPorts().money.createAdHoc(
      ctx,
      {
        unitId: a.unitId!,
        chargeHeadKey: CHARGE_HEAD.parking,
        amountPaise: due.amountPaise,
        refType: REF_TYPE.allotment,
        refId: a.id,
        dueDate: addDaysYmd(todayOf(ctx), billing.dueDays),
      },
      t,
    );
  await a.update({ lastBilledMonth: due.month, version: a.version + 1 }, { transaction: t });
  await auditParking(ctx, t, {
    action: AUDIT.allotmentCharged,
    entityType: ENTITY.allotment,
    entityId: a.id,
    after: { invoiceId: raised?.invoiceId ?? null, amountPaise: due.amountPaise, month: due.month },
  });
  return raised;
}

/** `lifecycle.createHolderAllotment` (8.7 flow after the unit and slot locks). */
export async function createHolderAllotmentCore(
  ctx: Ctx,
  input: CreateHolderAllotmentInput,
  t: Transaction,
): Promise<{ allotment: AllotmentDto; invoices: RaisedInvoice[] }> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  const slot = await lockSlot(sid, input.slotId, t);
  const unit = await Unit.findOne({ where: { id: input.unitId, societyId: sid }, transaction: t });
  if (!unit || unit.status !== 'ACTIVE') throw unitNotFound();
  assertEligibleUnit(unit);
  // BR-19-10, BR-19-3
  if (!ALLOTTABLE_USAGES.includes(slot.slotUsage))
    throw new UnprocessableError(ERR.slotNotAllottable, 'This slot cannot be allotted to a flat', [
      { field: 'slotId', message: 'Guest and reserved slots are never allotted' },
    ]);
  if (slot.status !== 'ACTIVE')
    throw new UnprocessableError(ERR.slotOutOfService, 'This slot is out of service', [
      { field: 'slotId', message: 'Out of service' },
    ]);
  const reason = input.reason?.trim() || null;
  if (slot.slotUsage === 'DIFFERENTLY_ABLED' && (!reason || reason.length < LIMITS.reasonMin))
    throw reasonRequired('reason');
  // BR-19-11
  const range = { fromDate: input.fromDate, toDate: input.toDate ?? null };
  assertAllotmentDates(range, today);
  // BR-19-14
  let parent: SlotAllotment | null = null;
  if (input.tenure === 'RENTED') {
    if (!input.parentAllotmentId)
      throw new ValidationError([{ field: 'parentAllotmentId', message: 'Required for a rental' }]);
    parent = await lockAllotment(sid, input.parentAllotmentId, t);
    const problem = rentalProblem(parent, { slotId: slot.id, unitId: unit.id, ...range });
    if (problem)
      throw new UnprocessableError(problem, 'This rental does not fit its parent allotment', [
        { field: 'parentAllotmentId', message: problem },
      ]);
  } else if (input.parentAllotmentId)
    throw new ValidationError([{ field: 'parentAllotmentId', message: 'Only a rental has a parent' }]);
  // BR-19-13
  if (input.tenure === 'OWNED') {
    if (slot.unitId) await assertParkingUnitOwner(sid, unit.id, slot.unitId, input.fromDate);
    if (!input.documentFileId && !NO_DOC_SOURCES.has(input.source))
      throw new UnprocessableError(ERR.documentRequired, 'Attach the allotment letter or sale deed', [
        { field: 'documentFileId', message: 'Document required' },
      ]);
  }
  // BR-19-12, BR-19-18
  const candidate = { ...range, tenure: input.tenure, parentAllotmentId: parent?.id ?? null };
  await assertSlotFree(sid, slot.id, candidate, t);
  const offer = await slotOnOffer(sid, slot.id, t);
  if (offer && offer.unitId !== unit.id)
    throw new ConflictError(ERR.slotOnOffer, 'This slot is offered to a flat on the waitlist');
  // BR-19-19 (charges need `parking.parking_charges`; without it the allotment is NONE)
  const chargesOn = await entitlements.isFeatureOn(sid, ENT.charges as never);
  const def = defaultCharge(input.tenure, slot.vehicleClass, await parkingSettings(sid));
  const chargeMode = chargesOn ? (input.chargeMode ?? def.chargeMode) : 'NONE';
  const monthlyChargePaise = chargesOn ? (input.monthlyChargePaise ?? def.monthlyChargePaise) : 0;
  const oneTimeChargePaise = chargesOn ? (input.oneTimeChargePaise ?? 0) : 0;
  assertCharge(chargeMode, monthlyChargePaise);
  const a = await SlotAllotment.create(
    {
      societyId: sid,
      slotId: slot.id,
      unitId: unit.id,
      tenure: input.tenure,
      source: input.source,
      status: statusOnCreate(input.fromDate, today),
      parentAllotmentId: parent?.id ?? null,
      previousAllotmentId: input.previousAllotmentId ?? null,
      fromDate: input.fromDate,
      toDate: range.toDate,
      reason,
      documentFileId: input.documentFileId ?? null,
      chargeMode,
      monthlyChargePaise,
      oneTimeChargePaise,
      createdBy: userIdOf(ctx),
      updatedBy: userIdOf(ctx),
    },
    { transaction: t },
  );
  if (input.documentFileId && !CARRY_SOURCES.has(input.source))
    await parkingPorts().files.link(
      ctx,
      [input.documentFileId],
      'slot_allotment',
      a.id,
      FILE_PURPOSE.record,
      t,
    );
  await auditParking(ctx, t, {
    action: AUDIT.allotmentCreated,
    entityType: ENTITY.allotment,
    entityId: a.id,
    entityLabel: slot.slotCode,
    after: snapshot(a),
  });
  const invoices: RaisedInvoice[] = [];
  const act = await raiseActivationCharge(ctx, a, t);
  if (act) invoices.push(act);
  if (oneTimeChargePaise > 0) {
    const billing = await billingSettings(sid);
    const inv = await parkingPorts().money.createAdHoc(
      ctx,
      {
        unitId: unit.id,
        chargeHeadKey: CHARGE_HEAD.parking,
        amountPaise: oneTimeChargePaise,
        refType: REF_TYPE.allotment,
        refId: a.id,
        dueDate: addDaysYmd(today, billing.dueDays),
      },
      t,
    );
    await a.update({ oneTimeInvoiceId: inv.invoiceId, version: a.version + 1 }, { transaction: t });
    await auditParking(ctx, t, {
      action: AUDIT.allotmentCharged,
      entityType: ENTITY.allotment,
      entityId: a.id,
      after: { invoiceId: inv.invoiceId, amountPaise: oneTimeChargePaise, month: null, oneTime: true },
    });
    invoices.push(inv);
  }
  await recomputePriorityGroups(sid, unit.id, today, t);
  notifyAfterCommit(
    t,
    NOTIFY.allotmentCreated,
    [{ unitId: unit.id }],
    allotNotifyData(a, slot.slotCode, unit.label),
    {
      societyId: sid,
      sourceType: ENTITY.allotment,
      sourceId: a.id,
    },
  );
  unitChangedAfterCommit(t, unit.id);
  slotsChangedAfterCommit(t, sid, [slot.id]);
  vehiclesChangedAfterCommit(t, sid);
  touchReports(t, sid);
  return {
    allotment: await allotmentDto(sid, a, t),
    invoices: invoices.map(i => ({
      invoiceId: i.invoiceId,
      invoiceNo: i.invoiceNo,
      totalPaise: i.totalPaise,
    })),
  };
}

/**
 * BR-19-14 / BR-19-15: ends (or schedules the end of) one allotment on `toDate` and its open RENTED children on the same day with
 * `PARENT_ENDED` (a child that would start after `toDate` is CANCELLED). The caller locked the slot and the allotment `a`.
 * `toDate < today` → ENDED now; otherwise the row stays ACTIVE / SCHEDULED with `toDate` and the reason, and the daily job ends it.
 */
export async function endAllotment(
  ctx: Ctx,
  a: SlotAllotment,
  toDate: string,
  endReason: EndReason,
  t: Transaction,
  o: { endNote?: string | null; audit?: string; notify?: boolean } = {},
): Promise<{ endedNow: boolean }> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  if (toDate < a.fromDate)
    throw new UnprocessableError(ERR.allotmentDatesInvalid, 'The end date cannot be before the start date', [
      { field: 'toDate', message: 'Before the start date' },
    ]);
  const endsNow = toDate < today;
  const status = endsNow
    ? allotmentMachine.assert(a.status, 'END')
    : allotmentMachine.assert(a.status, 'SET_END');
  const before = snapshot(a);
  await a.update(
    {
      status,
      toDate,
      endReason,
      endNote: o.endNote ?? a.endNote ?? null,
      endedAt: now(),
      endedBy: userIdOf(ctx),
      version: a.version + 1,
      updatedBy: userIdOf(ctx),
    },
    { transaction: t },
  );
  if (o.audit !== '')
    await auditParking(ctx, t, {
      action: o.audit ?? AUDIT.allotmentEnded,
      entityType: ENTITY.allotment,
      entityId: a.id,
      before,
      after: snapshot(a),
      reason: endReason,
    });
  const touched = [a];
  const children = await SlotAllotment.findAll({
    where: { societyId: sid, parentAllotmentId: a.id, status: { [Op.in]: [...OPEN_ALLOTMENT_STATUSES] } },
    order: [['id', 'ASC']],
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  for (const c of children) {
    const cb = snapshot(c);
    if (c.fromDate > toDate) {
      await c.update(
        {
          status: allotmentMachine.assert(c.status, 'CANCEL'),
          endReason: 'PARENT_ENDED',
          endedAt: now(),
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
    } else {
      const childTo = c.toDate !== null && c.toDate < toDate ? c.toDate : toDate;
      const childNow = childTo < today;
      await c.update(
        {
          status: childNow ? allotmentMachine.assert(c.status, 'END') : c.status,
          toDate: childTo,
          endReason: 'PARENT_ENDED',
          endedAt: now(),
          endedBy: userIdOf(ctx),
          version: c.version + 1,
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
      await auditParking(ctx, t, {
        action: AUDIT.allotmentEnded,
        entityType: ENTITY.allotment,
        entityId: c.id,
        before: cb,
        after: snapshot(c),
        reason: 'PARENT_ENDED',
      });
    }
    touched.push(c);
  }
  const slot = await ParkingSlot.findOne({ where: { id: a.slotId, societyId: sid }, transaction: t });
  const labels = await unitLabels(
    sid,
    touched.map(x => x.unitId),
    t,
  );
  for (const x of touched) {
    if (x.status === 'ENDED' && x.unitId) await recomputePriorityGroups(sid, x.unitId, today, t);
    if (o.notify !== false && x.unitId && x.status !== 'CANCELLED')
      notifyAfterCommit(
        t,
        NOTIFY.allotmentEnded,
        [{ unitId: x.unitId }],
        allotNotifyData(x, slot?.slotCode ?? '', labels.get(x.unitId) ?? ''),
        { societyId: sid, sourceType: ENTITY.allotment, sourceId: x.id },
      );
    unitChangedAfterCommit(t, x.unitId);
  }
  slotsChangedAfterCommit(t, sid, [a.slotId]);
  vehiclesChangedAfterCommit(t, sid);
  touchReports(t, sid);
  return { endedNow: endsNow };
}
