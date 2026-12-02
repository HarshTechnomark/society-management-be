import { Op, type Transaction } from 'sequelize';
import { AccessCard, LocationNode, Resident, SocietyMember, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { audit } from '../../utils/audit';
import { ConflictError, NotFoundError, UnprocessableError, ValidationError } from '../../utils/errors';
import { pageMeta } from '../../utils/pagination';
import type { Ctx } from '../../types/context';
import { deposits } from '../accounts/accounts.public';
import { invoices } from '../billing/billing.public';
import {
  AUDIT,
  CARD_OPEN,
  ENTITY,
  ERR,
  RT,
  roomGate,
  type CardHolderType,
  type CardStatus,
} from './gate.constants';
import { settleDeposit } from './gate.cards.deposits';
import { addDaysToDate, localDate } from './gate.rules';
import {
  activeUnit,
  emitAfterCommit,
  gateSettings,
  lockRow,
  nodeNames,
  societyIdOf,
  unitLabels,
} from './gate.shared';
import { cardMachine, initialCardStatus, type CardAction } from './gate.state';

/**
 * Part 17.4 access cards (8.14.1, 8.14.2; BR-17-53 to 55; 6.9). Writes lock the row, check `version`, audit in the transaction and emit
 * `gate.access_card.changed` on the gate room after commit. Deposits go through module 13 (`deposits.request` / `requestRefund`), the replacement
 * fee through module 11 (`invoices.createAdHoc`, head `ACCESS_CARD_FEE`).
 */
export async function cardDtos(rows: AccessCard[], t?: Transaction) {
  if (!rows.length) return [];
  const societyId = rows[0]!.societyId;
  const units = await unitLabels(
    societyId,
    rows.map(r => r.unitId),
    t,
  );
  const zones = await nodeNames(
    societyId,
    rows.flatMap(r => r.zoneNodeIds ?? []),
    t,
  );
  return rows.map(c => {
    const zoneIds = (c.zoneNodeIds ?? []).map(Number);
    return {
      id: c.id,
      cardNumber: c.cardNumber,
      rfidUid: c.rfidUid,
      holderType: c.holderType,
      holderName: c.holderName,
      holderUserId: c.holderUserId,
      unitId: c.unitId,
      unitLabel: c.unitId ? (units.get(c.unitId) ?? null) : null,
      zoneNodeIds: zoneIds,
      zones: zoneIds.map(id => ({ id, name: zones.get(id) ?? '' })),
      status: c.status,
      validUntil: c.validUntil,
      depositPaise: Number(c.depositPaise),
      depositId: c.depositId,
      depositStatus: c.depositStatus,
      depositRefundedPaise: Number(c.depositRefundedPaise),
      replacementFeePaise: Number(c.replacementFeePaise),
      replacementInvoiceId: c.replacementInvoiceId,
      replacesCardId: c.replacesCardId,
      issuedAt: c.issuedAt,
      returnedAt: c.returnedAt,
      lostReportedAt: c.lostReportedAt,
      lostNote: c.lostNote,
      blockedAt: c.blockedAt,
      blockReason: c.blockReason,
      cancelledAt: c.cancelledAt,
      cancelReason: c.cancelReason,
      version: c.version,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    };
  });
}
const one = async (c: AccessCard, t?: Transaction) => (await cardDtos([c], t))[0]!;

const inUse = (field: 'cardNumber' | 'rfidUid') =>
  field === 'cardNumber'
    ? new ConflictError(ERR.cardNumberInUse, 'An open card already has this number')
    : new ConflictError(ERR.rfidInUse, 'An open card already has this RFID');

/** 8.14.1 / 8.14.3: `holderUserId` and `issuedToUserId` must be an active member or an active resident user of the society. */
export async function assertSocietyUser(
  societyId: number,
  userId: number,
  field: string,
  t?: Transaction,
): Promise<void> {
  const member = await SocietyMember.findOne({
    where: { societyId, userId, status: 'ACTIVE' },
    attributes: ['id'],
    transaction: t,
  });
  if (member) return;
  const resident = await Resident.findOne({
    where: { societyId, userId, status: 'ACTIVE' },
    attributes: ['id'],
    transaction: t,
  });
  if (!resident)
    throw new UnprocessableError(ERR.businessRuleFailed, 'Not a member or resident of this society', [
      { field, message: 'Unknown user' },
    ]);
}

export interface CardCreateInput {
  cardNumber: string;
  rfidUid?: string;
  holderType: CardHolderType;
  holderName: string;
  holderUserId?: number;
  unitId?: number;
  zoneNodeIds?: number[];
  validUntil?: string;
  depositPaise?: number;
  replacesCardId?: number;
}

/** 8.14.1 issue (BR-17-53, BR-17-54). Response: the card plus `depositId` and `paymentOrderId` (module 13; the order is created after commit). */
export async function issueCard(ctx: Ctx, input: CardCreateInput) {
  const societyId = societyIdOf(ctx);
  const today = localDate(now());
  if (input.validUntil && (input.validUntil < today || input.validUntil > addDaysToDate(today, 3653)))
    throw new ValidationError([{ field: 'validUntil', message: 'Today up to 10 years ahead' }]);
  const settings = await gateSettings(societyId);
  const depositPaise = input.depositPaise ?? (input.unitId ? Number(settings.accessCardDepositPaise) : 0);
  if (depositPaise > 0 && !input.unitId)
    throw new UnprocessableError(ERR.depositUnitRequired, 'A deposit needs a flat', [
      { field: 'unitId', message: 'Required with a deposit' },
    ]);
  return sequelize.transaction(async t => {
    if (input.unitId) await activeUnit(societyId, input.unitId, t);
    if (input.holderUserId) await assertSocietyUser(societyId, input.holderUserId, 'holderUserId', t);
    const zones = input.zoneNodeIds ?? [];
    if (
      zones.length &&
      (await LocationNode.count({
        where: { societyId, status: 'ACTIVE', id: { [Op.in]: zones } },
        transaction: t,
      })) !== zones.length
    )
      throw new UnprocessableError(ERR.locationInvalid, 'Not an active place of this society', [
        { field: 'zoneNodeIds', message: 'Pick active places' },
      ]);
    if (input.replacesCardId) {
      const old = await AccessCard.findOne({
        where: { id: input.replacesCardId, societyId, status: 'LOST' },
        attributes: ['id'],
        transaction: t,
      });
      if (!old)
        throw new UnprocessableError(ERR.replacedCardInvalid, 'The replaced card must be a lost card', [
          { field: 'replacesCardId', message: 'Not a lost card of this society' },
        ]);
    }
    for (const field of ['cardNumber', 'rfidUid'] as const) {
      const value = input[field];
      if (!value) continue;
      const clash = await AccessCard.findOne({
        where: { societyId, [field]: value, status: { [Op.in]: [...CARD_OPEN] } },
        attributes: ['id'],
        transaction: t,
      });
      if (clash) throw inUse(field);
    }
    const status = initialCardStatus(depositPaise);
    let c: AccessCard;
    try {
      c = await AccessCard.create(
        {
          societyId,
          cardNumber: input.cardNumber,
          rfidUid: input.rfidUid ?? null,
          holderType: input.holderType,
          holderName: input.holderName,
          holderUserId: input.holderUserId ?? null,
          unitId: input.unitId ?? null,
          zoneNodeIds: zones,
          status,
          validUntil: input.validUntil ?? null,
          depositPaise,
          depositId: null,
          depositStatus: 'NONE',
          replacementInvoiceId: null,
          replacesCardId: input.replacesCardId ?? null,
          issuedAt: status === 'ISSUED' ? now() : null,
          issuedBy: ctx.user?.id ?? null,
          returnedAt: null,
          returnedTo: null,
          lostReportedAt: null,
          lostNote: null,
          blockedAt: null,
          blockReason: null,
          cancelledAt: null,
          cancelReason: null,
          createdBy: ctx.user?.id ?? null,
          updatedBy: ctx.user?.id ?? null,
        },
        { transaction: t },
      );
    } catch (err) {
      if ((err as Error).name !== 'SequelizeUniqueConstraintError') throw err;
      throw inUse(
        /rfid/i.test(JSON.stringify((err as { fields?: unknown }).fields ?? (err as Error).message))
          ? 'rfidUid'
          : 'cardNumber',
      );
    }
    let paymentOrderId: number | null = null;
    if (depositPaise > 0) {
      const d = await deposits.request(
        ctx,
        {
          unitId: input.unitId!,
          kind: 'ACCESS_CARD',
          refType: ENTITY.accessCard,
          refId: c.id,
          amountPaise: depositPaise,
          title: `Access card ${c.cardNumber} deposit`,
        },
        t,
      );
      c.depositId = d.depositId;
      c.depositStatus = 'AWAITING';
      paymentOrderId = d.paymentOrderId;
      await c.save({ transaction: t });
    }
    await audit(
      ctx,
      {
        action: AUDIT.cardIssued,
        entityType: ENTITY.accessCard,
        entityId: c.id,
        entityLabel: c.cardNumber,
        after: {
          cardNumber: c.cardNumber,
          status: c.status,
          holderType: c.holderType,
          unitId: c.unitId,
          depositPaise,
          depositId: c.depositId,
          replacesCardId: c.replacesCardId,
        },
        societyId,
      },
      t,
    );
    emitChanged(t, c);
    return { ...(await one(c, t)), depositId: c.depositId, paymentOrderId };
  });
}

function emitChanged(t: Transaction, c: AccessCard): void {
  emitAfterCommit(t, roomGate(c.societyId), RT.accessCardChanged, {
    cardId: c.id,
    cardNumber: c.cardNumber,
    status: c.status,
  });
}

/** One 8.14.2 action under the row lock with the version check and its audit row. */
async function act(
  ctx: Ctx,
  id: number,
  version: number,
  action: CardAction,
  auditAction: string,
  apply: (c: AccessCard, t: Transaction) => Promise<Record<string, unknown>>,
  reason: string | null,
) {
  const societyId = societyIdOf(ctx);
  return sequelize.transaction(async t => {
    const c = await lockRow(AccessCard, societyId, id, t, ERR.cardNotFound, version);
    const from = c.status;
    const to: CardStatus = cardMachine.assert(from, action);
    const fromDeposit = c.depositStatus;
    const extra = await apply(c, t);
    c.status = to;
    c.version += 1;
    c.updatedBy = ctx.user?.id ?? null;
    await c.save({ transaction: t });
    await audit(
      ctx,
      {
        action: auditAction,
        entityType: ENTITY.accessCard,
        entityId: c.id,
        entityLabel: c.cardNumber,
        before: { status: from, depositStatus: fromDeposit },
        after: { status: to, depositStatus: c.depositStatus, ...extra },
        reason,
        societyId,
      },
      t,
    );
    emitChanged(t, c);
    return one(c, t);
  });
}

export const blockCard = (ctx: Ctx, id: number, b: { reason: string; version: number }) =>
  act(
    ctx,
    id,
    b.version,
    'BLOCK',
    AUDIT.cardBlocked,
    async c => {
      c.blockedAt = now();
      c.blockReason = b.reason;
      return {};
    },
    b.reason,
  );

export const unblockCard = (ctx: Ctx, id: number, b: { version: number }) =>
  act(
    ctx,
    id,
    b.version,
    'UNBLOCK',
    AUDIT.cardUnblocked,
    async c => {
      c.blockedAt = null;
      c.blockReason = null;
      return {};
    },
    null,
  );

/** BR-17-55 return: refund request with an optional damage deduction (`422 DEDUCTION_EXCEEDS_DEPOSIT` above the deposit). */
export const returnCard = (
  ctx: Ctx,
  id: number,
  b: { deductionPaise?: number; reason: string; version: number },
) =>
  act(
    ctx,
    id,
    b.version,
    'RETURN',
    AUDIT.cardReturned,
    async (c, t) => {
      const deduction = b.deductionPaise ?? 0;
      c.depositStatus = await settleDeposit(ctx, c, 'RETURN', deduction, b.reason, t);
      c.returnedAt = now();
      c.returnedTo = ctx.user?.id ?? null;
      return { deductionPaise: deduction };
    },
    b.reason,
  );

/** BR-17-55 lost: the deposit is forfeited; with `chargeReplacementFee` an ad-hoc `ACCESS_CARD_FEE` invoice due in 7 days. */
export const reportCardLost = (
  ctx: Ctx,
  id: number,
  b: { note: string; chargeReplacementFee?: boolean; replacementFeePaise?: number; version: number },
) =>
  act(
    ctx,
    id,
    b.version,
    'LOSE',
    AUDIT.cardLost,
    async (c, t) => {
      c.depositStatus = await settleDeposit(ctx, c, 'LOSE', 0, b.note, t);
      c.lostReportedAt = now();
      c.lostNote = b.note;
      if (!b.chargeReplacementFee) return {};
      const fee =
        b.replacementFeePaise ?? Number((await gateSettings(c.societyId)).accessCardReplacementFeePaise);
      if (fee <= 0) return { replacementFeePaise: 0 };
      if (!c.unitId)
        throw new UnprocessableError(ERR.depositUnitRequired, 'A replacement fee needs a flat to bill', [
          { field: 'chargeReplacementFee', message: 'The card has no flat' },
        ]);
      const inv = await invoices.createAdHoc(
        ctx,
        {
          unitId: c.unitId,
          chargeHeadKey: 'ACCESS_CARD_FEE',
          amountPaise: fee,
          refType: ENTITY.accessCard,
          refId: c.id,
          dueDate: addDaysToDate(localDate(now()), 7),
        },
        t,
      );
      c.replacementFeePaise = fee;
      c.replacementInvoiceId = inv.invoiceId;
      return { replacementFeePaise: fee, replacementInvoiceId: inv.invoiceId };
    },
    b.note,
  );

/** 6.9 cancel a card issued by mistake (PENDING_DEPOSIT only); the unpaid deposit is cancelled by module 13. */
export const cancelCard = (ctx: Ctx, id: number, b: { reason: string; version: number }) =>
  act(
    ctx,
    id,
    b.version,
    'CANCEL',
    AUDIT.cardCancelled,
    async (c, t) => {
      c.depositStatus = await settleDeposit(ctx, c, 'CANCEL', 0, b.reason, t);
      c.cancelledAt = now();
      c.cancelReason = b.reason;
      return {};
    },
    b.reason,
  );

// ------------------------------------------------------------------ reads
export interface CardListQuery {
  status?: CardStatus;
  holderType?: CardHolderType;
  unitId?: number;
  q?: string;
  page: number;
  limit: number;
  sortBy: 'createdAt' | 'cardNumber';
  sortOrder: 'asc' | 'desc';
}
export async function listCards(societyId: number, q: CardListQuery) {
  const where: Record<string | symbol, unknown> = { societyId };
  if (q.status) where.status = q.status;
  if (q.holderType) where.holderType = q.holderType;
  if (q.unitId) where.unitId = q.unitId;
  if (q.q) {
    const like = `%${q.q.replace(/[\\%_]/g, m => `\\${m}`)}%`;
    where[Op.or] = [{ cardNumber: { [Op.like]: like.toUpperCase() } }, { holderName: { [Op.like]: like } }];
  }
  const dir = q.sortOrder.toUpperCase();
  const { rows, count } = await AccessCard.findAndCountAll({
    where,
    order: [
      [q.sortBy, dir],
      ['id', dir],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return { data: await cardDtos(rows), pagination: pageMeta(q.page, q.limit, count) };
}
export async function cardDetail(societyId: number, id: number) {
  const c = await AccessCard.findOne({ where: { id, societyId } });
  if (!c) throw new NotFoundError(ERR.cardNotFound, 'Access card not found');
  return one(c);
}
/** `GET /gate/access-cards/lookup`: the open card (PENDING_DEPOSIT, ISSUED, BLOCKED) by number or RFID. */
export async function lookupCard(societyId: number, q: { cardNumber?: string; rfidUid?: string }) {
  const c = await AccessCard.findOne({
    where: {
      societyId,
      status: { [Op.in]: [...CARD_OPEN] },
      ...(q.cardNumber ? { cardNumber: q.cardNumber } : { rfidUid: q.rfidUid! }),
    },
  });
  if (!c) throw new NotFoundError(ERR.cardNotFound, 'Access card not found');
  const d = await one(c);
  return {
    id: d.id,
    cardNumber: d.cardNumber,
    status: d.status,
    holderName: d.holderName,
    holderType: d.holderType,
    unitLabel: d.unitLabel,
    validUntil: d.validUntil,
    zones: d.zones,
  };
}
