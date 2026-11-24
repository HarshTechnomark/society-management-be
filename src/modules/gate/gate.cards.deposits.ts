import type { Transaction } from 'sequelize';
import { AccessCard, KeyRegisterEntry } from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { audit } from '../../utils/audit';
import type { Ctx } from '../../types/context';
import { deposits, type DepositOwnerHooks } from '../accounts/accounts.public';
import { AUDIT, ENTITY, NOTIFY, RT, roomGate, type GateDepositStatus } from './gate.constants';
import { assertDeduction } from './gate.rules';
import { emitAfterCommit, notifyAfterCommit, unitLabels } from './gate.shared';
import { cardMachine, nextDepositStatus } from './gate.state';

/**
 * Part 17.4 deposit plumbing of access cards and keys (BR-17-54 to 56, 8.15): the module 13 owner callbacks `onDepositPaid` / `onDepositRefunded`
 * (both idempotent; module 13 passes a context with the society) and `settleDeposit`, used by the return, lost and cancel actions.
 */

type DepositRow = { depositId: number | null; depositStatus: GateDepositStatus; depositPaise: number };

/**
 * BR-17-55: what a return (`deductionPaise` for damage), a loss (full deduction) or a cancel does to the deposit. An unpaid (AWAITING) deposit is
 * cancelled by module 13 (`requestRefund` cancels an AWAITING_PAYMENT deposit) → `NONE`; a HELD deposit gets the deduction and a refund request →
 * `REFUND_REQUESTED`, or `FORFEITED` when everything is deducted. Returns the new `depositStatus`.
 */
export async function settleDeposit(
  ctx: Ctx,
  row: DepositRow,
  mode: 'RETURN' | 'LOSE' | 'CANCEL',
  deductionPaise: number,
  reason: string,
  t: Transaction,
): Promise<GateDepositStatus> {
  const amount = Number(row.depositPaise);
  if (!row.depositId || row.depositStatus === 'NONE') {
    if (deductionPaise > 0) assertDeduction(deductionPaise, 0);
    return row.depositStatus;
  }
  if (mode === 'RETURN') assertDeduction(deductionPaise, amount);
  if (row.depositStatus === 'AWAITING') {
    await deposits.requestRefund(ctx, row.depositId, { deductionPaise: 0, reason }, t);
    return nextDepositStatus('AWAITING', 'CANCELLED') ?? 'NONE';
  }
  if (row.depositStatus !== 'HELD') return row.depositStatus;
  const deduction = mode === 'LOSE' ? amount : deductionPaise;
  assertDeduction(deduction, amount);
  await deposits.requestRefund(ctx, row.depositId, { deductionPaise: deduction, reason }, t);
  return deduction === amount ? 'FORFEITED' : 'REFUND_REQUESTED';
}

/** `onDepositRefunded` status: REFUNDED, or FORFEITED when nothing came back for a LOST item. Null when the callback was already applied. */
function refundedStatus(
  cur: GateDepositStatus,
  refundedPaise: number,
  lost: boolean,
): GateDepositStatus | null {
  if (cur === 'REFUNDED' || cur === 'NONE') return null;
  if (cur === 'FORFEITED') return refundedPaise > 0 ? 'REFUNDED' : null;
  return refundedPaise === 0 && lost ? 'FORFEITED' : 'REFUNDED';
}

const societyOf = (ctx: Ctx): number | null => ctx.society?.id ?? null;

// ------------------------------------------------------------------ access cards
export const cardDepositHooks: DepositOwnerHooks = {
  /** 6.9 `PENDING_DEPOSIT → ISSUED`, `depositStatus = HELD`, notify `gate.access_card_ready` (8.15). */
  async onDepositPaid(ctx, input, t) {
    const where = { id: input.refId, ...(societyOf(ctx) ? { societyId: societyOf(ctx)! } : {}) };
    const c = await AccessCard.findOne({ where, transaction: t, lock: t.LOCK.UPDATE });
    if (!c) {
      logger.warn({ input }, 'gate access_card onDepositPaid: card not found');
      return;
    }
    const next = nextDepositStatus(c.depositStatus, 'PAID');
    if (!next) return;
    c.depositStatus = next;
    c.depositId = c.depositId ?? input.depositId;
    const activated = cardMachine.can(c.status, 'DEPOSIT_PAID');
    if (activated) {
      c.status = cardMachine.assert(c.status, 'DEPOSIT_PAID');
      c.issuedAt = now();
    }
    c.version += 1;
    await c.save({ transaction: t });
    await audit(
      ctx,
      {
        action: AUDIT.cardActivated,
        entityType: ENTITY.accessCard,
        entityId: c.id,
        entityLabel: c.cardNumber,
        before: { status: activated ? 'PENDING_DEPOSIT' : c.status, depositStatus: 'AWAITING' },
        after: { status: c.status, depositStatus: c.depositStatus, depositId: input.depositId },
        societyId: c.societyId,
      },
      t,
    );
    emitAfterCommit(t, roomGate(c.societyId), RT.accessCardChanged, {
      cardId: c.id,
      cardNumber: c.cardNumber,
      status: c.status,
    });
    if (activated) {
      const label = c.unitId ? ((await unitLabels(c.societyId, [c.unitId], t)).get(c.unitId) ?? null) : null;
      notifyAfterCommit(
        t,
        NOTIFY.accessCardReady,
        [...(c.holderUserId ? [c.holderUserId] : []), ...(c.unitId ? [{ unitId: c.unitId }] : [])],
        { cardId: c.id, cardNumber: c.cardNumber, unitLabel: label },
        { societyId: c.societyId },
      );
    }
  },
  /** `depositRefundedPaise` and REFUNDED (or FORFEITED for a LOST card with nothing refunded). */
  async onDepositRefunded(ctx, input, t) {
    const where = { id: input.refId, ...(societyOf(ctx) ? { societyId: societyOf(ctx)! } : {}) };
    const c = await AccessCard.findOne({ where, transaction: t, lock: t.LOCK.UPDATE });
    if (!c) {
      logger.warn({ input }, 'gate access_card onDepositRefunded: card not found');
      return;
    }
    const next = refundedStatus(c.depositStatus, input.refundedPaise, c.status === 'LOST');
    if (!next) return;
    c.depositStatus = next;
    c.depositRefundedPaise = Math.min(Number(input.refundedPaise), Number(c.depositPaise));
    c.version += 1;
    await c.save({ transaction: t });
  },
};

// ------------------------------------------------------------------ keys
export const keyDepositHooksImpl: DepositOwnerHooks = {
  /** `depositStatus = HELD` (the key stays OUT). */
  async onDepositPaid(ctx, input, t) {
    const where = { id: input.refId, ...(societyOf(ctx) ? { societyId: societyOf(ctx)! } : {}) };
    const k = await KeyRegisterEntry.findOne({ where, transaction: t, lock: t.LOCK.UPDATE });
    if (!k) {
      logger.warn({ input }, 'gate key_register_entry onDepositPaid: entry not found');
      return;
    }
    const next = nextDepositStatus(k.depositStatus, 'PAID');
    if (!next) return;
    k.depositStatus = next;
    k.depositId = k.depositId ?? input.depositId;
    k.version += 1;
    await k.save({ transaction: t });
  },
  async onDepositRefunded(ctx, input, t) {
    const where = { id: input.refId, ...(societyOf(ctx) ? { societyId: societyOf(ctx)! } : {}) };
    const k = await KeyRegisterEntry.findOne({ where, transaction: t, lock: t.LOCK.UPDATE });
    if (!k) {
      logger.warn({ input }, 'gate key_register_entry onDepositRefunded: entry not found');
      return;
    }
    const next = refundedStatus(k.depositStatus, input.refundedPaise, k.status === 'LOST');
    if (!next) return;
    k.depositStatus = next;
    k.depositRefundedPaise = Math.min(Number(input.refundedPaise), Number(k.depositPaise));
    k.version += 1;
    await k.save({ transaction: t });
  },
};
