import type { Transaction } from 'sequelize';
import { Delivery } from '../../models';
import { addHours, now } from '../../lib/clock';
import { audit } from '../../utils/audit';
import { AppError, NotFoundError, UnprocessableError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { AUDIT, ENTITY, ERR, FILE_PURPOSE, LIMITS, NOTIFY, RT, roomGate, roomUnit } from './gate.constants';
import { decryptCode, deliveryCodeHash, encryptCode, randomDigits, sameHash } from './gate.crypto';
import { gatePorts } from './gate.ports';
import { collectDecision, deviceTime } from './gate.rules';
import {
  eventMeta,
  activeUnit,
  defaultGateNode,
  deferFail,
  emitAfterCommit,
  lockRow,
  notifyAfterCommit,
  replayOf,
  societyIdOf,
  touchReports,
  type Deferred,
} from './gate.shared';
import { deliveryMachine } from './gate.state';
import type { DeliveryCollectInput, DeliveryReceiveInput, GateSite, OfflineMeta } from './gate.types';

/** Delivery core (8.7; BR-17-34 to 37). The collection code is shown only to residents of the unit (`deliveryCode`), never to the gate or audit. */

export const lockDelivery = (
  societyId: number,
  id: number,
  t: Transaction,
  version?: number,
): Promise<Delivery> => lockRow(Delivery, societyId, id, t, ERR.deliveryNotFound, version);

/** The decrypted 4-digit code (residents of the unit only, while AT_GATE). */
export const deliveryCode = (d: Delivery): string | null =>
  d.status === 'AT_GATE' ? decryptCode(d.collectCodeEnc) : null;

function emitDelivery(t: Transaction, d: Delivery, unitEvent: string | null): void {
  emitAfterCommit(t, roomGate(d.societyId), RT.gateDeliveryUpdated, {
    deliveryId: d.id,
    status: d.status,
    handoverAllowed: !!d.handoverAllowedUntil && d.handoverAllowedUntil.getTime() > now().getTime(),
  });
  if (unitEvent)
    emitAfterCommit(t, roomUnit(d.unitId), unitEvent, {
      deliveryId: d.id,
      courierName: d.courierName,
      status: d.status,
    });
  touchReports(t, d.societyId);
}

/**
 * 8.7.1 receive (BR-17-34): random 4-digit code (hash over `societyId:id:code`, so the row is created first with a placeholder hash and updated in the
 * same transaction), photo link, audit, after commit `gate.delivery_received` (with the code) to the unit's residents and `delivery.received`.
 * Replays of the same `clientEventId` return the stored row with `duplicate: true`.
 */
export async function receiveDelivery(
  ctx: Ctx,
  site: GateSite,
  input: DeliveryReceiveInput,
  t: Transaction,
): Promise<{ id: number; unitLabel: string; status: 'AT_GATE'; receivedAt: Date; duplicate: boolean }> {
  const societyId = societyIdOf(ctx);
  const unit = await activeUnit(societyId, input.unitId, t);
  const replay = await replayOf(
    Delivery,
    societyId,
    input.clientEventId,
    { unitId: input.unitId, courierName: input.courierName, packageCount: input.packageCount ?? 1 },
    t,
  );
  if (replay)
    return {
      id: replay.id,
      unitLabel: unit.label,
      status: 'AT_GATE',
      receivedAt: replay.receivedAt,
      duplicate: true,
    };
  const at = now();
  const dtm = deviceTime(input.deviceRecordedAt ? new Date(input.deviceRecordedAt) : null, at);
  const gate = site.gateNodeId ?? (await defaultGateNode(societyId, t));
  if (!gate) throw new UnprocessableError(ERR.gateInvalid, 'The society has no active gate');
  const code = randomDigits(4);
  const d = await Delivery.create(
    {
      societyId,
      unitId: unit.id,
      courierName: input.courierName.trim().slice(0, 60),
      recipientName: input.recipientName ?? null,
      packageCount: input.packageCount ?? 1,
      shelfLabel: input.shelfLabel ?? null,
      isPerishable: input.isPerishable ?? false,
      photoFileId: input.photoFileId ?? null,
      collectCodeHash: '0'.repeat(64),
      collectCodeEnc: encryptCode(code),
      receivedAt: dtm.at,
      receivedGateNodeId: gate,
      receivedByUserId: ctx.user!.id,
      guardDeviceId: site.deviceId,
      handoverAllowedUntil: null,
      handoverAllowedBy: null,
      collectedAt: null,
      collectedByName: null,
      collectedByUserId: null,
      collectMethod: null,
      handedOverByUserId: null,
      overrideReason: null,
      returnedAt: null,
      returnReason: null,
      lastReminderAt: null,
      agedAlertedAt: null,
      clientEventId: input.clientEventId,
      deviceRecordedAt: input.deviceRecordedAt ? new Date(input.deviceRecordedAt) : null,
      offlineCaptured: dtm.offlineCaptured,
      createdBy: ctx.user!.id,
      updatedBy: ctx.user!.id,
    },
    { transaction: t },
  );
  d.collectCodeHash = deliveryCodeHash(societyId, d.id, code);
  await d.save({ transaction: t });
  if (input.photoFileId)
    await gatePorts().files.link(ctx, [input.photoFileId], 'delivery', d.id, FILE_PURPOSE.visitorPhoto, t);
  await audit(
    ctx,
    {
      action: AUDIT.deliveryReceived,
      entityType: ENTITY.delivery,
      entityId: d.id,
      entityLabel: d.courierName,
      after: {
        unitId: d.unitId,
        courierName: d.courierName,
        packageCount: d.packageCount,
        shelfLabel: d.shelfLabel,
        clientEventId: d.clientEventId,
      },
      societyId,
    },
    t,
  );
  notifyAfterCommit(
    t,
    NOTIFY.deliveryReceived,
    [{ unitId: d.unitId }],
    {
      deliveryId: d.id,
      courierName: d.courierName,
      unitLabel: unit.label,
      shelfLabel: d.shelfLabel,
      collectCode: code,
      packageCount: d.packageCount,
    },
    { societyId },
  );
  emitDelivery(t, d, RT.deliveryReceived);
  return { id: d.id, unitLabel: unit.label, status: 'AT_GATE', receivedAt: d.receivedAt, duplicate: false };
}

/**
 * 8.7.3 collect (BR-17-35, row lock): CODE (wrong code → attempts + 1 committed, `deferFail(422 DELIVERY_CODE_INVALID)` with `attemptsLeft`; the
 * fifth → `deferFail(429 DELIVERY_CODE_LOCKED)`), RESIDENT_CONFIRMED (valid allowance), OVERRIDE (reason 10–300, no valid allowance). A replay of the
 * same `clientEventId` on a COLLECTED parcel returns 200.
 */
export async function collectDelivery(
  ctx: Ctx,
  site: GateSite,
  id: number,
  input: DeliveryCollectInput,
  t: Transaction,
): Promise<{ id: number; status: 'COLLECTED'; collectedAt: Date } | Deferred> {
  const societyId = societyIdOf(ctx);
  const d = await lockDelivery(societyId, id, t);
  if (d.status === 'COLLECTED' && input.clientEventId)
    return { id: d.id, status: 'COLLECTED', collectedAt: d.collectedAt! };
  deliveryMachine.assert(d.status, 'COLLECT');
  const at = now();
  const matches =
    input.method === 'CODE' &&
    !!input.code &&
    sameHash(deliveryCodeHash(societyId, d.id, input.code), d.collectCodeHash);
  const decision = collectDecision(d, input.method, matches, at);
  if (!decision.ok) {
    if (
      decision.code === 'DELIVERY_CODE_INVALID' ||
      (decision.code === 'DELIVERY_CODE_LOCKED' &&
        input.method === 'CODE' &&
        d.codeAttempts < LIMITS.deliveryCodeMaxAttempts)
    ) {
      d.codeAttempts = Math.min(d.codeAttempts + 1, LIMITS.deliveryCodeMaxAttempts);
      await d.save({ transaction: t });
      emitDelivery(t, d, null);
    }
    if (decision.code === 'DELIVERY_CODE_INVALID')
      return deferFail(
        new UnprocessableError(ERR.deliveryCodeInvalid, 'Wrong collection code', [
          { field: 'code', message: 'Wrong code', attemptsLeft: decision.attemptsLeft },
        ]),
      );
    if (decision.code === 'DELIVERY_CODE_LOCKED')
      return deferFail(
        new AppError(
          429,
          ERR.deliveryCodeLocked,
          'Too many wrong codes. Ask the resident to allow the handover.',
        ),
      );
    throw new UnprocessableError(ERR.handoverNotAllowed, 'This handover method is not allowed now');
  }
  if (input.method === 'OVERRIDE' && (!input.overrideReason || input.overrideReason.trim().length < 10))
    throw new UnprocessableError(ERR.businessRuleFailed, 'Give a reason of at least 10 characters', [
      { field: 'overrideReason', message: '10 to 300 characters' },
    ]);
  const dtm = deviceTime(input.deviceRecordedAt ? new Date(input.deviceRecordedAt) : null, at);
  d.status = 'COLLECTED';
  d.collectedAt = dtm.at < d.receivedAt ? d.receivedAt : dtm.at;
  d.collectedByName = input.collectedByName.trim().slice(0, 120);
  d.collectMethod = input.method;
  d.handedOverByUserId = ctx.user?.id ?? null;
  d.overrideReason = input.method === 'OVERRIDE' ? input.overrideReason!.slice(0, 300) : null;
  if (input.method === 'RESIDENT_CONFIRMED') d.collectedByUserId = d.handoverAllowedBy;
  d.version += 1;
  d.updatedBy = ctx.user?.id ?? null;
  await d.save({ transaction: t });
  await audit(
    ctx,
    {
      action: AUDIT.deliveryCollected,
      entityType: ENTITY.delivery,
      entityId: d.id,
      before: { status: 'AT_GATE' },
      after: {
        status: 'COLLECTED',
        method: input.method,
        ...eventMeta(t, input.clientEventId),
        deviceId: site.deviceId,
      },
      reason: d.overrideReason,
      societyId,
    },
    t,
  );
  notifyAfterCommit(
    t,
    NOTIFY.deliveryCollected,
    [{ unitId: d.unitId }],
    { deliveryId: d.id, courierName: d.courierName, collectedByName: d.collectedByName },
    { societyId },
  );
  emitDelivery(t, d, RT.deliveryCollected);
  return { id: d.id, status: 'COLLECTED', collectedAt: d.collectedAt };
}

/** 8.7.4 return to courier (BR-17-37): AT_GATE → RETURNED (gate: `clientEventId`; admin: `version`). */
export async function returnDelivery(
  ctx: Ctx,
  id: number,
  input: OfflineMeta & { reason: string; version?: number },
  t: Transaction,
): Promise<Delivery> {
  const societyId = societyIdOf(ctx);
  const d = await lockDelivery(societyId, id, t, input.version);
  d.status = deliveryMachine.assert(d.status, 'RETURN');
  const dtm = deviceTime(input.deviceRecordedAt ? new Date(input.deviceRecordedAt) : null, now());
  d.returnedAt = dtm.at < d.receivedAt ? d.receivedAt : dtm.at;
  d.returnReason = input.reason.slice(0, 300);
  d.version += 1;
  d.updatedBy = ctx.user?.id ?? null;
  await d.save({ transaction: t });
  await audit(
    ctx,
    {
      action: AUDIT.deliveryReturned,
      entityType: ENTITY.delivery,
      entityId: d.id,
      before: { status: 'AT_GATE' },
      after: { status: 'RETURNED', ...eventMeta(t, input.clientEventId) },
      reason: input.reason,
      societyId,
    },
    t,
  );
  notifyAfterCommit(
    t,
    NOTIFY.deliveryReturned,
    [{ unitId: d.unitId }],
    { deliveryId: d.id, courierName: d.courierName, reason: d.returnReason },
    { societyId },
  );
  emitDelivery(t, d, null);
  return d;
}

/** 8.7.4 resident "Allow handover": the unit must be one of `ctx.unitIds` (404 otherwise); allowance for 2 hours. */
export async function allowHandover(
  ctx: Ctx,
  id: number,
  collectorName: string,
  t: Transaction,
): Promise<Delivery> {
  const societyId = societyIdOf(ctx);
  const d = await lockDelivery(societyId, id, t);
  if (!(ctx.unitIds ?? []).includes(d.unitId))
    throw new NotFoundError(ERR.deliveryNotFound, 'Delivery not found');
  deliveryMachine.assert(d.status, 'ALLOW_HANDOVER');
  d.handoverAllowedUntil = addHours(now(), LIMITS.handoverAllowHours);
  d.handoverAllowedBy = ctx.user?.id ?? null;
  d.version += 1;
  await d.save({ transaction: t });
  await audit(
    ctx,
    {
      action: AUDIT.deliveryHandoverAllowed,
      entityType: ENTITY.delivery,
      entityId: d.id,
      after: { until: d.handoverAllowedUntil, collectorName },
      societyId,
    },
    t,
  );
  emitDelivery(t, d, null);
  return d;
}
