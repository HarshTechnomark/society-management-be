import { Op, UniqueConstraintError, type Transaction, type WhereOptions } from 'sequelize';
import { Vehicle, VehicleSticker } from '../../models';
import { now } from '../../lib/clock';
import { AppError, UnprocessableError, ValidationError } from '../../utils/errors';
import { pageMeta, type PageMeta } from '../../utils/pagination';
import type { Ctx } from '../../types/context';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AUDIT,
  CHARGE_HEAD,
  ENT,
  ENTITY,
  ERR,
  LIMITS,
  NUMBER_SERIES,
  REF_TYPE,
  type ReplaceReason,
  type TagType,
} from './parking.constants';
import { stickerDtos } from './parking.dto';
import { parkingPorts } from './parking.ports';
import { renewedValidTo, stickerDefaultFee, stickerValidTo } from './parking.rules';
import {
  auditParking,
  billingSettings,
  lockSticker,
  lockVehicle,
  nextParkingNo,
  parkingSettings,
  parkingTx,
  snapshot,
  societyIdOf,
  todayOf,
  touchReports,
  unitChangedAfterCommit,
  userIdOf,
  vehiclesChangedAfterCommit,
} from './parking.shared';
import { invalidState, replacedStickerStatus, stickerMachine } from './parking.state';
import { addDaysYmd } from './parking.time';
import type { StickerDto } from './parking.types';
import type { StickerIssueInput, StickerListQuery, StickerReplaceInput } from './parking.stickers.validation';

/**
 * Part 19.2 stickers and tags (8.13, BR-19-35 … 39). Issue and replace lock the vehicle row, then check every uniqueness rule (the unique keys
 * `uq_vs_no`, `uq_vs_rfid`, `uq_vs_active_vehicle`, `uq_vs_active_fastag` back them up under races). Fees go through module 11 `createAdHoc`
 * (head `PARKING`, refType `vehicle_sticker`) only when `parking.parking_charges` is on; validity only with `parking.sticker_renewal_cycle`.
 */

const conflict = (code: string, message: string, field: string) =>
  new AppError(409, code, message, [{ field, message }]);
const numberExists = () =>
  conflict(ERR.stickerNumberExists, 'This sticker number was already used', 'stickerNo');
const uidInUse = () => conflict(ERR.tagUidInUse, 'This tag is already in use', 'rfidUid');
const fastagInUse = () =>
  conflict(ERR.fastagInUse, 'This FASTag is already linked to another sticker', 'fastagId');
const hasActive = () =>
  conflict(ERR.vehicleHasActiveSticker, 'This vehicle already has an issued tag of this type', 'tagType');
const notActive = () =>
  new UnprocessableError(ERR.stickerVehicleNotActive, 'Stickers are issued only to active vehicles', [
    { field: 'vehicleId', message: 'The vehicle is not active' },
  ]);

const uniqueGuard = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof UniqueConstraintError) {
      const msg = `${err.message} ${JSON.stringify(err.fields ?? {})} ${(err.parent as { sqlMessage?: string })?.sqlMessage ?? ''}`;
      if (msg.includes('uq_vs_no')) throw numberExists();
      if (msg.includes('uq_vs_rfid')) throw uidInUse();
      if (msg.includes('uq_vs_active_fastag')) throw fastagInUse();
      if (msg.includes('uq_vs_active_vehicle')) throw hasActive();
    }
    throw err;
  }
};

interface NewTag {
  tagType: TagType;
  stickerNo?: string;
  rfidUid?: string | null;
  fastagId?: string | null;
  issuedOn: string;
  feePaise?: number;
  note?: string | null;
}

/** BR-19-37: the fee and its invoice. An explicit fee > 0 without `parking.parking_charges` is `402`; a defaulted one becomes 0. */
async function resolveFee(ctx: Ctx, sent: number | undefined, replacement: boolean): Promise<number> {
  const sid = societyIdOf(ctx);
  const charges = await entitlements.isFeatureOn(sid, ENT.charges as never);
  if (sent !== undefined) {
    if (sent > 0 && !charges) await entitlements.assertFeature(ctx, ENT.charges as never);
    return sent;
  }
  return charges ? stickerDefaultFee(await parkingSettings(sid), replacement) : 0;
}
async function raiseFee(
  ctx: Ctx,
  st: VehicleSticker,
  feePaise: number,
  t: Transaction,
): Promise<number | null> {
  if (feePaise <= 0) return null;
  const sid = societyIdOf(ctx);
  const { dueDays } = await billingSettings(sid);
  const inv = await parkingPorts().money.createAdHoc(
    ctx,
    {
      unitId: st.unitId,
      chargeHeadKey: CHARGE_HEAD.parking,
      amountPaise: feePaise,
      refType: REF_TYPE.sticker,
      refId: st.id,
      dueDate: addDaysYmd(todayOf(ctx), dueDays) as never,
    },
    t,
  );
  return inv.invoiceId;
}

/** BR-19-35 / 36 checks and the insert of one ISSUED row (the vehicle row is locked by the caller). */
async function insertSticker(
  ctx: Ctx,
  v: Vehicle,
  tag: NewTag,
  fee: number,
  t: Transaction,
): Promise<VehicleSticker> {
  const sid = societyIdOf(ctx);
  if (v.status !== 'ACTIVE') throw notActive();
  if (
    await VehicleSticker.count({
      where: { societyId: sid, vehicleId: v.id, tagType: tag.tagType, status: 'ISSUED' },
      transaction: t,
    })
  )
    throw hasActive();
  if (
    tag.stickerNo &&
    (await VehicleSticker.count({ where: { societyId: sid, stickerNo: tag.stickerNo }, transaction: t }))
  )
    throw numberExists();
  if (tag.rfidUid) {
    // BR-19-36: unique for ever in this module, and not an access card of module 17
    if (await VehicleSticker.count({ where: { societyId: sid, rfidUid: tag.rfidUid }, transaction: t }))
      throw uidInUse();
    if (await parkingPorts().gate.isUidInUse(sid, tag.rfidUid)) throw uidInUse();
  }
  if (
    tag.fastagId &&
    (await VehicleSticker.count({
      where: { societyId: sid, fastagId: tag.fastagId, status: 'ISSUED' },
      transaction: t,
    }))
  )
    throw fastagInUse();
  const renewal = await entitlements.isFeatureOn(sid, ENT.stickerRenewal as never);
  const months = renewal ? (await parkingSettings(sid)).stickerValidityMonths : 0;
  const st = await VehicleSticker.create(
    {
      societyId: sid,
      vehicleId: v.id,
      unitId: v.unitId,
      tagType: tag.tagType,
      stickerNo: tag.stickerNo ?? (await nextParkingNo(sid, NUMBER_SERIES.sticker, t)),
      rfidUid: tag.rfidUid ?? null,
      fastagId: tag.fastagId ?? null,
      status: 'ISSUED',
      issuedOn: tag.issuedOn,
      validTo: stickerValidTo(tag.issuedOn, months),
      feePaise: fee,
      note: tag.note ?? null,
      createdBy: userIdOf(ctx),
      updatedBy: userIdOf(ctx),
    },
    { transaction: t },
  );
  const invoiceId = await raiseFee(ctx, st, fee, t);
  if (invoiceId) await st.update({ feeInvoiceId: invoiceId }, { transaction: t });
  await auditParking(ctx, t, {
    action: AUDIT.stickerIssued,
    entityType: ENTITY.sticker,
    entityId: st.id,
    entityLabel: st.stickerNo,
    after: snapshot(st),
  });
  return st;
}

function afterWrite(t: Transaction, societyId: number, unitId: number): void {
  vehiclesChangedAfterCommit(t, societyId);
  unitChangedAfterCommit(t, unitId);
  touchReports(t, societyId);
}
async function dto(societyId: number, id: number): Promise<StickerDto> {
  return (await stickerDtos(societyId, [(await VehicleSticker.findByPk(id))!]))[0]!;
}

// ------------------------------------------------------------------ issue (8.13 POST)
export async function issueSticker(ctx: Ctx, input: StickerIssueInput): Promise<StickerDto> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  const issuedOn = input.issuedOn ?? today;
  if (issuedOn > today || issuedOn < addDaysYmd(today, -LIMITS.stickerIssueBackDays))
    throw new ValidationError([{ field: 'issuedOn', message: 'Use a date within the last 30 days' }]);
  const fee = await resolveFee(ctx, input.feePaise, false);
  const st = await uniqueGuard(() =>
    parkingTx(async t => {
      const v = await lockVehicle(sid, input.vehicleId, t);
      const row = await insertSticker(
        ctx,
        v,
        { ...input, tagType: input.tagType ?? 'STICKER', issuedOn },
        fee,
        t,
      );
      afterWrite(t, sid, v.unitId);
      return row;
    }),
  );
  return dto(sid, st.id);
}

// ------------------------------------------------------------------ return, lost, revoke (8.13)
async function simpleAction(
  ctx: Ctx,
  id: number,
  version: number,
  action: 'RETURN' | 'LOSE' | 'REVOKE',
  patch: (today: string, st: VehicleSticker) => Partial<VehicleSticker>,
  auditAction: string,
  reason?: string,
): Promise<StickerDto> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  await parkingTx(async t => {
    const st = await lockSticker(sid, id, t, version);
    const status = stickerMachine.assert(st.status, action);
    const before = snapshot(st);
    await st.update(
      { ...patch(today, st), status, version: st.version + 1, updatedBy: userIdOf(ctx) },
      { transaction: t },
    );
    await auditParking(ctx, t, {
      action: auditAction,
      entityType: ENTITY.sticker,
      entityId: st.id,
      entityLabel: st.stickerNo,
      before,
      after: snapshot(st),
      reason: reason ?? null,
    });
    afterWrite(t, sid, st.unitId);
  });
  return dto(sid, id);
}
const dateWithin = (d: string | undefined, st: VehicleSticker, today: string, field: string): string => {
  const v = d ?? today;
  if (v > today || v < st.issuedOn)
    throw new ValidationError([{ field, message: 'Use a date between the issue date and today' }]);
  return v;
};
export const returnSticker = (ctx: Ctx, id: number, i: { version: number; returnedOn?: string }) =>
  simpleAction(
    ctx,
    id,
    i.version,
    'RETURN',
    (today, st) => ({ returnedOn: dateWithin(i.returnedOn, st, today, 'returnedOn') }),
    AUDIT.stickerReturned,
  );
export const loseSticker = (
  ctx: Ctx,
  id: number,
  i: { version: number; lostReportedOn?: string; note?: string },
) =>
  simpleAction(
    ctx,
    id,
    i.version,
    'LOSE',
    (today, st) => ({
      lostReportedOn: dateWithin(i.lostReportedOn, st, today, 'lostReportedOn'),
      ...(i.note !== undefined ? { note: i.note } : {}),
    }),
    AUDIT.stickerLost,
  );
export const revokeSticker = (ctx: Ctx, id: number, i: { version: number; reason: string }) =>
  simpleAction(
    ctx,
    id,
    i.version,
    'REVOKE',
    () => ({ revokedAt: now(), revokeReason: i.reason }),
    AUDIT.stickerRevoked,
    i.reason,
  );

// ------------------------------------------------------------------ replace (8.13, BR-19-39)
export async function replaceSticker(ctx: Ctx, id: number, input: StickerReplaceInput): Promise<StickerDto> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  const fee = await resolveFee(ctx, input.feePaise, true);
  const created = await uniqueGuard(() =>
    parkingTx(async t => {
      const pre = await VehicleSticker.findOne({ where: { id, societyId: sid }, transaction: t });
      // lock order: vehicle, then sticker
      const v = pre ? await lockVehicle(sid, pre.vehicleId, t) : null;
      const old = await lockSticker(sid, id, t, input.version);
      stickerMachine.assert(old.status, 'REPLACE');
      const status = replacedStickerStatus(input.reason as ReplaceReason);
      const rfidUid = input.rfidUid ?? null;
      const fastagId = input.fastagId ?? (old.tagType === 'FASTAG_LINKED' ? old.fastagId : null);
      if (old.tagType === 'RFID_TAG' && !rfidUid)
        throw new ValidationError([
          { field: 'rfidUid', message: 'A new RFID tag needs its UID (old tags are never re-issued)' },
        ]);
      if (old.tagType !== 'RFID_TAG' && input.rfidUid)
        throw new ValidationError([{ field: 'rfidUid', message: 'Only for an RFID tag' }]);
      if (old.tagType !== 'FASTAG_LINKED' && input.fastagId)
        throw new ValidationError([{ field: 'fastagId', message: 'Only for a FASTag' }]);
      const before = snapshot(old);
      await old.update(
        {
          status,
          ...(status === 'LOST' ? { lostReportedOn: today } : {}),
          version: old.version + 1,
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
      const next = await insertSticker(
        ctx,
        v!,
        { tagType: old.tagType, stickerNo: input.stickerNo, rfidUid, fastagId, issuedOn: today },
        fee,
        t,
      );
      await old.update({ replacedById: next.id }, { transaction: t });
      await auditParking(ctx, t, {
        action: AUDIT.stickerReplaced,
        entityType: ENTITY.sticker,
        entityId: old.id,
        entityLabel: old.stickerNo,
        before,
        after: snapshot(old),
        reason: input.reason,
      });
      afterWrite(t, sid, old.unitId);
      return next;
    }),
  );
  return dto(sid, created.id);
}

// ------------------------------------------------------------------ renew (8.13, BR-19-38)
export async function renewSticker(
  ctx: Ctx,
  id: number,
  input: { version: number; feePaise?: number },
): Promise<StickerDto> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  const fee = await resolveFee(ctx, input.feePaise, false);
  const months = (await parkingSettings(sid)).stickerValidityMonths;
  await parkingTx(async t => {
    const st = await lockSticker(sid, id, t, input.version);
    stickerMachine.assert(st.status, 'RENEW');
    if (!st.validTo || months <= 0) throw invalidState('sticker', st.status, 'RENEW');
    const before = snapshot(st);
    const invoiceId = await raiseFee(ctx, st, fee, t);
    await st.update(
      {
        validTo: renewedValidTo(st.validTo, today, months),
        ...(invoiceId ? { feePaise: fee, feeInvoiceId: invoiceId } : {}),
        version: st.version + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await auditParking(ctx, t, {
      action: AUDIT.stickerRenewed,
      entityType: ENTITY.sticker,
      entityId: st.id,
      entityLabel: st.stickerNo,
      before,
      after: { ...snapshot(st), renewalFeePaise: fee, renewalInvoiceId: invoiceId },
    });
    afterWrite(t, sid, st.unitId);
  });
  return dto(sid, id);
}

// ------------------------------------------------------------------ list (8.13 GET)
export async function listStickers(
  ctx: Ctx,
  q: StickerListQuery,
): Promise<{ data: StickerDto[]; pagination: PageMeta }> {
  const sid = societyIdOf(ctx);
  const where: Record<string | symbol, unknown> = {
    societyId: sid,
    status: { [Op.in]: q.status ?? ['ISSUED'] },
  };
  if (q.tagType) where.tagType = q.tagType;
  if (q.vehicleId) where.vehicleId = q.vehicleId;
  if (q.unitId) where.unitId = q.unitId;
  if (q.expiringWithinDays)
    where.validTo = { [Op.ne]: null, [Op.lte]: addDaysYmd(todayOf(ctx), q.expiringWithinDays) };
  if (q.q) where.stickerNo = { [Op.like]: `%${q.q.toUpperCase().replace(/[\\%_]/g, m => `\\${m}`)}%` };
  const dir = q.sortOrder.toUpperCase();
  const { rows, count } = await VehicleSticker.findAndCountAll({
    where: where as WhereOptions,
    order: [
      [q.sortBy, dir],
      ['id', dir],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return { data: await stickerDtos(sid, rows), pagination: pageMeta(q.page, q.limit, count) };
}
