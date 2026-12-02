import { Op, type Transaction } from 'sequelize';
import { Vehicle, VehicleSticker } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import {
  AUDIT,
  ENTITY,
  type ChargeMode,
  type DeactivationReason,
  type Tenure,
  type AllotmentSource,
} from './parking.constants';
import { vehicleMachine } from './parking.state';
import {
  auditParking,
  snapshot,
  societyIdOf,
  touchReports,
  userIdOf,
  vehiclesChangedAfterCommit,
} from './parking.shared';
import type { AllotmentDto, RaisedInvoice } from './parking.types';
import { createHolderAllotmentCore } from './parking.allotments.core';

/**
 * The seam between the parts: operations one part owns and another part calls (same idea as `amenities.lifecycle.ts`). Keep the signatures;
 * the owner replaces the body. Every function runs in the caller's transaction `t` and assumes the caller already took the locks named in its
 * comment; side effects go through `t.afterCommit` helpers only.
 */

export interface CreateHolderAllotmentInput {
  slotId: number;
  unitId: number;
  tenure: Exclude<Tenure, 'GUEST'>;
  parentAllotmentId?: number | null;
  previousAllotmentId?: number | null;
  fromDate: string;
  toDate?: string | null;
  source: AllotmentSource;
  chargeMode?: ChargeMode;
  monthlyChargePaise?: number;
  oneTimeChargePaise?: number;
  documentFileId?: number | null;
  reason?: string | null;
}

export const lifecycle = {
  /**
   * Part 19.1 (8.7 flow after the locks): BR-19-10 … 14 and BR-19-18 checks, insert, `files.link`, the BR-19-20 activation charge, the BR-19-21
   * one-time invoice, `recomputePriorityGroups`, audit `parking.allotment.created`, after-commit notification / realtime / `touchReports`.
   * Callers lock the unit (`lockUnit`) and the slot (`lockSlot`) first. Part 19.4 calls it from waitlist accept (`source = WAITLIST`) and
   * draw-confirm offers never create allotments (accept does).
   */
  async createHolderAllotment(
    ctx: Ctx,
    input: CreateHolderAllotmentInput,
    t: Transaction,
  ): Promise<{ allotment: AllotmentDto; invoices: RaisedInvoice[] }> {
    return createHolderAllotmentCore(ctx, input, t);
  },

  /**
   * BR-19-27 / BR-19-30 deactivation (REAL, foundation): PENDING_VERIFICATION, ACTIVE or BLOCKED → INACTIVE with the reason; its ISSUED stickers
   * become REVOKED in the same transaction (audit `parking.sticker.revoked` per sticker, `parking.vehicle.deactivated`). Returns the revoked
   * sticker numbers (8.19 tells admins to collect them). Callers lock the vehicle row first (`lockVehicle`). Used by part 19.2 (admin deactivate,
   * resident remove, reconcile job) and by the module 09 hook.
   */
  async deactivateVehicle(
    ctx: Ctx,
    v: Vehicle,
    reason: DeactivationReason,
    t: Transaction,
    o: { note?: string | null; source?: 'admin' | 'resident' | 'system' } = {},
  ): Promise<{ revokedStickerNos: string[] }> {
    const societyId = societyIdOf(ctx);
    const before = snapshot(v);
    const status = vehicleMachine.assert(v.status, 'DEACTIVATE');
    const at = now();
    const stickers = await VehicleSticker.findAll({
      where: { societyId, vehicleId: v.id, status: 'ISSUED' },
      transaction: t,
      lock: t.LOCK.UPDATE,
      order: [['id', 'ASC']],
    });
    for (const st of stickers) {
      const sb = snapshot(st);
      await st.update(
        {
          status: 'REVOKED',
          revokedAt: at,
          revokeReason: `Vehicle deactivated (${reason})`,
          version: st.version + 1,
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
      await auditParking(ctx, t, {
        action: AUDIT.stickerRevoked,
        entityType: ENTITY.sticker,
        entityId: st.id,
        entityLabel: st.stickerNo,
        before: sb,
        after: snapshot(st),
      });
    }
    await v.update(
      {
        status,
        deactivatedAt: at,
        deactivationReason: reason,
        version: v.version + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await auditParking(ctx, t, {
      action: AUDIT.vehicleDeactivated,
      entityType: ENTITY.vehicle,
      entityId: v.id,
      entityLabel: v.regNo,
      before,
      after: { ...snapshot(v), source: o.source ?? 'admin', note: o.note ?? null },
      reason,
    });
    vehiclesChangedAfterCommit(t, societyId);
    touchReports(t, societyId);
    return { revokedStickerNos: stickers.map(s => s.stickerNo) };
  },
};

/** BR-19-30: the flat's registered vehicles owned by one resident (PENDING_VERIFICATION, ACTIVE, BLOCKED), locked, ascending id. */
export const vehiclesOwnedBy = (
  societyId: number,
  unitId: number,
  residentId: number,
  t: Transaction,
): Promise<Vehicle[]> =>
  Vehicle.findAll({
    where: {
      societyId,
      unitId,
      ownerResidentId: residentId,
      status: { [Op.in]: ['PENDING_VERIFICATION', 'ACTIVE', 'BLOCKED'] },
    },
    order: [['id', 'ASC']],
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
