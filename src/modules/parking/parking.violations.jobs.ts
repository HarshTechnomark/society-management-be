import { Op } from 'sequelize';
import { ParkingViolation } from '../../models';
import { now } from '../../lib/clock';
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
  PERM,
  RT,
  roomAdmin,
} from './parking.constants';
import { violationTextVars } from './parking.notify.templates';
import { jobMayRun } from './parking.jobs';
import { notifyNoNulls } from './parking.guest.service';
import { escalationDue } from './parking.rules';
import {
  auditParking,
  emitAfterCommit,
  locationLabels,
  lockViolation,
  membersWith,
  onDutyGuards,
  parkingSettings,
  parkingTx,
  slotCodes,
  snapshot,
  societyCtx,
  touchReports,
} from './parking.shared';
import { violationMachine } from './parking.state';
import { tellReporter } from './parking.violations.service';
import { registerGuestJobs } from './parking.guest.jobs';

/**
 * Part 19.3 job `parking:violation-escalation` (every 5 minutes, feature `parking.parking_fines`): BR-19-46 OPEN, OWNER_NOTIFIED or ACKNOWLEDGED
 * violations older than `parking.violationEscalationMinutes` become ESCALATED once (`escalatedAt`), telling members with
 * `parking.violations.edit` and the on-duty guards, and the reporter (`parking.violation_update`). One transaction per row, re-checked under the row lock.
 */
export async function runViolationEscalation(): Promise<{ escalated: number }> {
  const out = { escalated: 0 };
  const open = { status: { [Op.in]: ['OPEN', 'OWNER_NOTIFIED', 'ACKNOWLEDGED'] }, escalatedAt: null };
  const societies = (await ParkingViolation.findAll({
    where: open,
    attributes: ['societyId'],
    group: ['societyId'],
    raw: true,
  })) as unknown as { societyId: number }[];
  for (const { societyId } of societies) {
    if (!(await jobMayRun(societyId, JOBS.violationEscalation))) continue;
    const { violationEscalationMinutes } = await parkingSettings(societyId);
    const rows = await ParkingViolation.findAll({
      where: {
        ...open,
        societyId,
        createdAt: { [Op.lte]: new Date(now().getTime() - violationEscalationMinutes * 60_000) },
      },
      attributes: ['id'],
      order: [['createdAt', 'ASC']],
      limit: LIMITS.jobBatch,
    });
    for (const r of rows)
      try {
        if (await escalateOne(societyId, r.id)) out.escalated++;
      } catch (err) {
        logger.error({ err, violationId: r.id }, 'parking violation-escalation failed for a row');
      }
  }
  return out;
}

async function escalateOne(societyId: number, id: number): Promise<boolean> {
  const s = await parkingSettings(societyId);
  const at = now();
  const ctx = await societyCtx(societyId, 'parking:violation-escalation');
  return parkingTx(async t => {
    const row = await lockViolation(societyId, id, t);
    if (!escalationDue(row, s.violationEscalationMinutes, at)) return false;
    const before = snapshot(row);
    await row.update(
      {
        status: violationMachine.assert(row.status, 'ESCALATE') as never,
        escalatedAt: at,
        version: row.version + 1,
      },
      { transaction: t },
    );
    await auditParking(ctx, t, {
      action: AUDIT.violationEscalated,
      entityType: ENTITY.violation,
      entityId: row.id,
      entityLabel: row.violationNo,
      before,
      after: snapshot(row),
    });
    const slotCode = row.slotId
      ? ((await slotCodes(societyId, [row.slotId], t)).get(row.slotId) ?? null)
      : null;
    const loc = row.locationNodeId
      ? ((await locationLabels(societyId, [row.locationNodeId])).get(row.locationNodeId) ?? null)
      : null;
    const recipients = [
      ...new Set([
        ...(await membersWith(societyId, PERM.violationsEdit)),
        ...(await onDutyGuards(societyId)),
      ]),
    ];
    notifyNoNulls(
      t,
      NOTIFY.violationEscalated,
      recipients,
      {
        violationId: row.id,
        violationNo: row.violationNo,
        violationType: row.violationType,
        regNo: row.regNoDisplay ?? row.regNo,
        slotCode,
        place: slotCode ?? loc ?? row.locationText ?? '',
        status: row.status,
        ...violationTextVars(row.status, row.regNoDisplay ?? row.regNo),
      },
      { societyId, sourceType: ENTITY.violation, sourceId: row.id },
    );
    // §10 `parking.violation_update`: the reporter hears of every status change, the escalation too
    await tellReporter(t, ctx, row);
    emitAfterCommit(t, roomAdmin(societyId), RT.violationUpdated, {
      id: row.id,
      violationNo: row.violationNo,
      status: row.status,
    });
    touchReports(t, societyId);
    return true;
  });
}

export function registerViolationJobs(): void {
  registerProcessor(PARKING_QUEUE, JOBS.violationEscalation, () => runViolationEscalation());
  registerRepeatable(PARKING_QUEUE, JOBS.violationEscalation, JOB_SCHEDULE[JOBS.violationEscalation]);
}

/** Part 19.3: the one line of `registerParkingJobs()` (guest-overstay and violation-escalation). */
export function registerPart3Jobs(): void {
  registerGuestJobs();
  registerViolationJobs();
}
