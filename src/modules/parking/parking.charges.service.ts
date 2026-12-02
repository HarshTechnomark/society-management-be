import { Op, QueryTypes } from 'sequelize';
import { ParkingSlot, SlotAllotment, Unit, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import type { Ctx } from '../../types/context';
import { AppError } from '../../utils/errors';
import { pageMeta, type PageMeta } from '../../utils/pagination';
import { notify } from '../communication/communication.public';
import {
  AUDIT,
  BILLING_PASS_THROUGH,
  CHARGE_HEAD,
  ENTITY,
  JOBS,
  NOTIFY,
  PERM,
  REF_TYPE,
} from './parking.constants';
import { jobMayRun } from './parking.jobs';
import { parkingPorts } from './parking.ports';
import { activeDaysIn, evAmount, evShare, monthlyChargeDue } from './parking.rules';
import {
  auditParking,
  billingSettings,
  lockAllotment,
  membersWith,
  parkingSettings,
  parkingTx,
  societyCtx,
  societyIdOf,
  todayOf,
  touchReports,
  unitLabels,
} from './parking.shared';
import {
  addDaysYmd,
  addMonthsYm,
  billingDateOf,
  daysInMonth,
  firstOfMonth,
  lastOfMonth,
  monthOf,
  todayIn,
  DEFAULT_TZ,
} from './parking.time';
import type { ReconcileRowDto } from './parking.types';

/**
 * Part 19.1 charges (spec 5.3, 8.10, 9.1 `monthly-charges` and `ev-billing`). Money goes only through `parkingPorts().money.createAdHoc`; the
 * month marker (`lastBilledMonth` / `evLastBilledMonth`) is written in the same transaction as the invoice, so a second run never bills twice.
 * A module 11 error rolls back that allotment's row only, is logged with its code and sends `parking.charge_failed` once per allotment and month
 * (module 16 `dedupeKey`).
 */

// ------------------------------------------------------------------ 8.10 reconcile
export async function reconcile(
  ctx: Ctx,
  q: { month?: string; page: number; limit: number },
): Promise<{ items: ReconcileRowDto[]; pagination: PageMeta; month: string; billingDate: string }> {
  const sid = societyIdOf(ctx);
  const month = q.month ?? monthOf(todayOf(ctx));
  const { billingDay } = await billingSettings(sid);
  const billingDate = billingDateOf(month, billingDay);
  const rows = await SlotAllotment.findAll({
    where: {
      societyId: sid,
      tenure: { [Op.ne]: 'GUEST' },
      status: { [Op.in]: ['SCHEDULED', 'ACTIVE', 'ENDED'] },
      fromDate: { [Op.lte]: billingDate },
      [Op.or]: [{ toDate: null }, { toDate: { [Op.gte]: billingDate } }],
    },
    include: [{ model: ParkingSlot, attributes: ['slotCode'] }],
    order: [['id', 'ASC']],
  });
  const labels = await unitLabels(
    sid,
    rows.map(r => r.unitId),
  );
  const byUnit = new Map<number, ReconcileRowDto>();
  for (const r of rows) {
    if (!r.unitId) continue;
    const row =
      byUnit.get(r.unitId) ??
      ({
        unitId: r.unitId,
        unitLabel: labels.get(r.unitId) ?? '',
        allotments: [],
        expectedPaise: 0,
        adhocInvoicedPaise: 0,
      } as ReconcileRowDto);
    const monthly = Number(r.monthlyChargePaise);
    row.allotments.push({
      allotmentId: r.id,
      slotCode: (r as unknown as { ParkingSlot: ParkingSlot }).ParkingSlot?.slotCode ?? '',
      chargeMode: r.chargeMode,
      monthlyChargePaise: monthly,
    });
    if (r.chargeMode !== 'NONE') row.expectedPaise += monthly;
    if (r.chargeMode === 'MONTHLY_ADHOC' && r.lastBilledMonth !== null && r.lastBilledMonth >= month)
      row.adhocInvoicedPaise += monthly;
    byUnit.set(r.unitId, row);
  }
  const all = [...byUnit.values()].sort((a, b) =>
    a.unitLabel.localeCompare(b.unitLabel, 'en', { numeric: true }),
  );
  const items = all.slice((q.page - 1) * q.limit, q.page * q.limit);
  return { items, pagination: pageMeta(q.page, q.limit, all.length), month, billingDate };
}

// ------------------------------------------------------------------ job helpers
const codeOf = (err: unknown): string => (err instanceof AppError ? err.code : 'INTERNAL_ERROR');
/** 9.1: `parking.charge_failed` to members with `finance.billing.view`, once per allotment and month. */
async function chargeFailed(
  societyId: number,
  a: SlotAllotment,
  month: string,
  errorCode: string,
): Promise<void> {
  try {
    const slot = await ParkingSlot.findOne({ where: { id: a.slotId, societyId }, attributes: ['slotCode'] });
    const unit = a.unitId
      ? await Unit.findOne({ where: { id: a.unitId, societyId }, attributes: ['label'] })
      : null;
    const to = await membersWith(societyId, PERM.billingView);
    if (!to.length) return;
    await notify(
      NOTIFY.chargeFailed,
      to,
      { allotmentId: a.id, slotCode: slot?.slotCode ?? '', unitLabel: unit?.label ?? '', month, errorCode },
      {
        societyId,
        dedupeKey: `parking-charge-failed:${a.id}:${month}`,
        sourceType: ENTITY.allotment,
        sourceId: a.id,
      },
    );
  } catch (err) {
    logger.error({ err, allotmentId: a.id }, 'parking charge_failed notification failed');
  }
}
/** Societies with at least one candidate row (one query), then the module 05 / plan guard per society. */
async function societiesWith(sql: string): Promise<number[]> {
  const rows = await sequelize.query<{ societyId: number }>(sql, { type: QueryTypes.SELECT });
  return rows.map(r => Number(r.societyId));
}

// ------------------------------------------------------------------ 9.1 parking:monthly-charges (BR-19-20)
export async function runMonthlyCharges(at: Date = now()): Promise<number> {
  const ids = await societiesWith(
    `SELECT DISTINCT societyId FROM slot_allotments WHERE status = 'ACTIVE' AND chargeMode = 'MONTHLY_ADHOC' AND tenure <> 'GUEST'`,
  );
  let done = 0;
  for (const societyId of ids) {
    try {
      if (!(await jobMayRun(societyId, JOBS.monthlyCharges))) continue;
      done += await monthlyChargesFor(societyId, at);
    } catch (err) {
      logger.error({ err, societyId }, 'parking:monthly-charges failed for a society');
    }
  }
  return done;
}

export async function monthlyChargesFor(societyId: number, at: Date = now()): Promise<number> {
  const ctx = await societyCtx(societyId, 'parking:monthly-charges');
  const today = todayIn(at, ctx.society?.timezone || DEFAULT_TZ);
  const month = monthOf(today);
  const billing = await billingSettings(societyId);
  const billingDate = billingDateOf(month, billing.billingDay);
  if (today < billingDate) return 0;
  const rows = await SlotAllotment.findAll({
    where: {
      societyId,
      status: 'ACTIVE',
      chargeMode: 'MONTHLY_ADHOC',
      tenure: { [Op.ne]: 'GUEST' },
      [Op.and]: [
        { [Op.or]: [{ lastBilledMonth: null }, { lastBilledMonth: { [Op.lt]: month } }] },
        { [Op.or]: [{ toDate: null }, { toDate: { [Op.gte]: billingDate } }] },
      ],
      fromDate: { [Op.lte]: billingDate },
    },
    attributes: ['id'],
    order: [['id', 'ASC']],
  });
  let n = 0;
  for (const { id } of rows) {
    try {
      const billed = await parkingTx(async t => {
        const a = await lockAllotment(societyId, id, t);
        if (!monthlyChargeDue(a, month, billingDate)) return false;
        const amount = Number(a.monthlyChargePaise);
        let invoiceId: number | null = null;
        if (amount > 0) {
          const inv = await parkingPorts().money.createAdHoc(
            ctx,
            {
              unitId: a.unitId!,
              chargeHeadKey: CHARGE_HEAD.parking,
              amountPaise: amount,
              refType: REF_TYPE.allotment,
              refId: a.id,
              dueDate: addDaysYmd(today, billing.dueDays),
            },
            t,
          );
          invoiceId = inv.invoiceId;
        }
        await a.update({ lastBilledMonth: month, version: a.version + 1 }, { transaction: t });
        await auditParking(ctx, t, {
          action: AUDIT.allotmentCharged,
          entityType: ENTITY.allotment,
          entityId: a.id,
          after: { invoiceId, amountPaise: amount, month },
        });
        touchReports(t, societyId);
        return true;
      });
      if (billed) n++;
    } catch (err) {
      const code = codeOf(err);
      logger.warn({ err, societyId, allotmentId: id, code, month }, 'parking:monthly-charges row failed');
      if (BILLING_PASS_THROUGH.includes(code)) {
        const a = await SlotAllotment.findOne({ where: { id, societyId } });
        if (a) await chargeFailed(societyId, a, month, code);
      }
    }
  }
  return n;
}

// ------------------------------------------------------------------ 9.1 parking:ev-billing (BR-19-22)
export async function runEvBilling(at: Date = now()): Promise<number> {
  const ids = await societiesWith(
    `SELECT DISTINCT a.societyId FROM slot_allotments a JOIN parking_slots s ON s.id = a.slotId
      WHERE s.evMeterId IS NOT NULL AND a.tenure <> 'GUEST' AND a.status IN ('ACTIVE','ENDED')`,
  );
  let done = 0;
  for (const societyId of ids) {
    try {
      if (!(await jobMayRun(societyId, JOBS.evBilling))) continue;
      done += await evBillingFor(societyId, at);
    } catch (err) {
      logger.error({ err, societyId }, 'parking:ev-billing failed for a society');
    }
  }
  return done;
}

/**
 * BR-19-22 for the previous calendar month P, run on or after the billing day: per EV slot with a meter, one module 21 reading for P; each
 * allotment that held or used the slot in P pays `evShare(amount, days, daysInMonth)` for its days (a holder's days exclude the days its RENTED
 * child used the slot: the renter is billed for those). No reading → `parking.ev_reading_missing` to parking admins, nothing billed (retried next
 * run). `evLastBilledMonth` prevents a second bill.
 */
export async function evBillingFor(societyId: number, at: Date = now()): Promise<number> {
  const ctx = await societyCtx(societyId, 'parking:ev-billing');
  const today = todayIn(at, ctx.society?.timezone || DEFAULT_TZ);
  const billing = await billingSettings(societyId);
  if (today < billingDateOf(monthOf(today), billing.billingDay)) return 0;
  const P = addMonthsYm(monthOf(today), -1);
  const first = firstOfMonth(P);
  const last = lastOfMonth(P);
  const tariff = (await parkingSettings(societyId)).evTariffPerKwhPaise;
  const slots = await ParkingSlot.findAll({
    where: { societyId, evMeterId: { [Op.ne]: null }, status: { [Op.ne]: 'ARCHIVED' } },
    order: [['id', 'ASC']],
  });
  let n = 0;
  for (const slot of slots) {
    const rows = await SlotAllotment.findAll({
      where: {
        societyId,
        slotId: slot.id,
        tenure: { [Op.ne]: 'GUEST' },
        status: { [Op.in]: ['ACTIVE', 'ENDED'] },
        fromDate: { [Op.lte]: last },
        [Op.or]: [{ toDate: null }, { toDate: { [Op.gte]: first } }],
      },
      order: [['id', 'ASC']],
    });
    const due = rows.filter(r => r.evLastBilledMonth === null || r.evLastBilledMonth < P);
    if (!due.length) continue;
    const reading = await parkingPorts().meters.consumptionForPeriod(societyId, slot.evMeterId!, first, last);
    if (!reading) {
      const admins = await membersWith(societyId, PERM.slotsEdit);
      const labels = await unitLabels(
        societyId,
        due.map(r => r.unitId),
      );
      for (const r of due)
        try {
          if (admins.length)
            await notify(
              NOTIFY.evReadingMissing,
              admins,
              {
                allotmentId: r.id,
                slotCode: slot.slotCode,
                unitLabel: labels.get(r.unitId!) ?? '',
                month: P,
              },
              {
                societyId,
                dedupeKey: `parking-ev-missing:${r.id}:${P}`,
                sourceType: ENTITY.allotment,
                sourceId: r.id,
              },
            );
        } catch (err) {
          logger.error({ err, allotmentId: r.id }, 'parking ev_reading_missing notification failed');
        }
      continue;
    }
    const amount = evAmount(reading.quantityMilli, tariff);
    const monthDays = daysInMonth(P);
    const daysOf = (r: SlotAllotment): number => {
      const own = activeDaysIn(P, r);
      if (r.parentAllotmentId !== null) return own;
      const used = rows
        .filter(c => c.parentAllotmentId === r.id)
        .reduce((sum, c) => sum + activeDaysIn(P, c), 0);
      return Math.max(0, own - used);
    };
    for (const r of due) {
      const share = evShare(amount, daysOf(r), monthDays);
      try {
        const billed = await parkingTx(async t => {
          const a = await lockAllotment(societyId, r.id, t);
          if (a.evLastBilledMonth !== null && a.evLastBilledMonth >= P) return false;
          let invoiceId: number | null = null;
          if (share > 0) {
            const inv = await parkingPorts().money.createAdHoc(
              ctx,
              {
                unitId: a.unitId!,
                chargeHeadKey: CHARGE_HEAD.ev,
                amountPaise: share,
                refType: REF_TYPE.allotmentEv,
                refId: a.id,
                dueDate: addDaysYmd(today, billing.dueDays),
              },
              t,
            );
            invoiceId = inv.invoiceId;
          }
          await a.update({ evLastBilledMonth: P, version: a.version + 1 }, { transaction: t });
          await auditParking(ctx, t, {
            action: AUDIT.allotmentCharged,
            entityType: ENTITY.allotment,
            entityId: a.id,
            after: {
              invoiceId,
              amountPaise: share,
              month: P,
              kind: 'EV',
              quantityMilli: String(reading.quantityMilli),
              isEstimated: reading.isEstimated,
            },
          });
          touchReports(t, societyId);
          return true;
        });
        if (billed) n++;
      } catch (err) {
        const code = codeOf(err);
        logger.warn({ err, societyId, allotmentId: r.id, code, month: P }, 'parking:ev-billing row failed');
        if (BILLING_PASS_THROUGH.includes(code)) await chargeFailed(societyId, r, P, code);
      }
    }
  }
  return n;
}
