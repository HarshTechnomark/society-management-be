import { Op } from 'sequelize';
import { SlotAllotment } from '../../models';
import { addMinutes, now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { registerProcessor, registerRepeatable } from '../../lib/queue';
import {
  AUDIT,
  ENTITY,
  JOBS,
  JOB_SCHEDULE,
  LIMITS,
  NOTIFY,
  PARKING_QUEUE,
  RT,
  roomGate,
} from './parking.constants';
import { guestSessionDtos } from './parking.dto';
import { jobMayRun } from './parking.jobs';
import { notifyNoNulls } from './parking.guest.service';
import { guestNoShowDue, overstayDue } from './parking.rules';
import {
  auditParking,
  flatResidentUserIds,
  lockAllotment,
  onDutyGuards,
  parkingSettings,
  parkingTx,
  snapshot,
  societyCtx,
  emitAfterCommit,
  touchReports,
  unitChangedAfterCommit,
} from './parking.shared';

/**
 * Part 19.3 job `parking:guest-overstay` (every 5 minutes, feature `parking.visitor_parking`): BR-19-33 overstay alerts (once, `overstayAlertedAt`)
 * to the host flat and the on-duty guards, and BR-19-34 no-shows (SCHEDULED pre-bookings not checked in by start + 60 minutes → CANCELLED
 * `NO_SHOW`). One transaction per row; the row is re-read under lock so a repeat run changes nothing.
 */
export async function runGuestOverstay(): Promise<{ alerted: number; noShows: number }> {
  const at = now();
  const out = { alerted: 0, noShows: 0 };
  const lateWhere = {
    tenure: 'GUEST',
    status: 'ACTIVE',
    overstayAlertedAt: null,
    guestEndsAt: { [Op.lt]: at },
  };
  const noShowWhere = {
    tenure: 'GUEST',
    status: 'SCHEDULED',
    guestStartsAt: { [Op.lt]: addMinutes(at, -LIMITS.guestNoShowMinutes) },
  };
  const societies = (await SlotAllotment.findAll({
    where: { [Op.or]: [lateWhere, noShowWhere] },
    attributes: ['societyId'],
    group: ['societyId'],
    raw: true,
  })) as unknown as { societyId: number }[];
  for (const { societyId } of societies) {
    if (!(await jobMayRun(societyId, JOBS.guestOverstay))) continue;
    const { guestOverstayGraceMinutes } = await parkingSettings(societyId);
    const late = await SlotAllotment.findAll({
      where: {
        ...lateWhere,
        societyId,
        guestEndsAt: { [Op.lt]: addMinutes(at, -guestOverstayGraceMinutes) },
      },
      attributes: ['id'],
      order: [['guestEndsAt', 'ASC']],
      limit: LIMITS.jobBatch,
    });
    for (const r of late)
      try {
        if (await alertOverstay(societyId, r.id)) out.alerted++;
      } catch (err) {
        logger.error({ err, allotmentId: r.id }, 'parking guest-overstay failed for a row');
      }
    const noShow = await SlotAllotment.findAll({
      where: { ...noShowWhere, societyId },
      attributes: ['id'],
      order: [['guestStartsAt', 'ASC']],
      limit: LIMITS.jobBatch,
    });
    for (const r of noShow)
      try {
        if (await markNoShow(societyId, r.id)) out.noShows++;
      } catch (err) {
        logger.error({ err, allotmentId: r.id }, 'parking guest no-show failed for a row');
      }
  }
  return out;
}

async function alertOverstay(societyId: number, id: number): Promise<boolean> {
  const ctx = await societyCtx(societyId, 'parking:guest-overstay');
  const s = await parkingSettings(societyId);
  const at = now();
  return parkingTx(async t => {
    const row = await lockAllotment(societyId, id, t);
    if (
      row.tenure !== 'GUEST' ||
      row.status !== 'ACTIVE' ||
      row.overstayAlertedAt ||
      !overstayDue(row.guestEndsAt as Date, s.guestOverstayGraceMinutes, at)
    )
      return false;
    await row.update({ overstayAlertedAt: at, version: row.version + 1 }, { transaction: t });
    await auditParking(ctx, t, {
      action: AUDIT.guestOverstayed,
      entityType: ENTITY.allotment,
      entityId: row.id,
      after: { overstayAlertedAt: at.toISOString(), guestEndsAt: (row.guestEndsAt as Date).toISOString() },
    });
    const dto = (await guestSessionDtos(societyId, [row], t))[0]!;
    const recipients = [
      ...new Set([
        ...(row.unitId ? await flatResidentUserIds(societyId, row.unitId) : []),
        ...(await onDutyGuards(societyId)),
      ]),
    ];
    notifyNoNulls(
      t,
      NOTIFY.guestOverstay,
      recipients,
      {
        allotmentId: dto.id,
        guestName: dto.guestName,
        guestRegNo: dto.guestRegNo,
        slotCode: dto.slotCode,
        hostUnitLabel: dto.hostUnitLabel,
        guestEndsAt: dto.guestEndsAt,
      },
      { societyId, sourceType: ENTITY.allotment, sourceId: row.id },
    );
    emitAfterCommit(t, roomGate(societyId), RT.guestUpdated, {
      allotmentId: row.id,
      slotCode: dto.slotCode,
      status: row.status,
    });
    return true;
  });
}

async function markNoShow(societyId: number, id: number): Promise<boolean> {
  const ctx = await societyCtx(societyId, 'parking:guest-overstay');
  const at = now();
  return parkingTx(async t => {
    const row = await lockAllotment(societyId, id, t);
    if (
      row.tenure !== 'GUEST' ||
      row.status !== 'SCHEDULED' ||
      !guestNoShowDue(row.guestStartsAt as Date, at)
    )
      return false;
    const before = snapshot(row);
    await row.update(
      { status: 'CANCELLED', endReason: 'NO_SHOW', endedAt: at, endedBy: null, version: row.version + 1 },
      { transaction: t },
    );
    await auditParking(ctx, t, {
      action: AUDIT.guestCancelled,
      entityType: ENTITY.allotment,
      entityId: row.id,
      before,
      after: snapshot(row),
    });
    const dto = (await guestSessionDtos(societyId, [row], t))[0]!;
    emitAfterCommit(t, roomGate(societyId), RT.guestUpdated, {
      allotmentId: row.id,
      slotCode: dto.slotCode,
      status: row.status,
    });
    unitChangedAfterCommit(t, row.unitId);
    touchReports(t, societyId);
    return true;
  });
}

export function registerGuestJobs(): void {
  registerProcessor(PARKING_QUEUE, JOBS.guestOverstay, () => runGuestOverstay());
  registerRepeatable(PARKING_QUEUE, JOBS.guestOverstay, JOB_SCHEDULE[JOBS.guestOverstay]);
}
