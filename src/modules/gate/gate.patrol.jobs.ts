import { Op } from 'sequelize';
import { GuardDevice, GuardShift, PatrolRound, PatrolScan, SocietySetting, sequelize } from '../../models';
import { registerProcessor, registerRepeatable } from '../../lib/queue';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { audit } from '../../utils/audit';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AUDIT,
  ENT,
  ENTITY,
  GATE_QUEUE,
  JOBS,
  JOB_TAG,
  NOTIFY,
  PERM,
  RT,
  SETTING,
  roomAdmin,
  roomGate,
} from './gate.constants';
import { endShiftCore } from './gate.guards.core';
import { societyAllowed } from './gate.jobs';
import { plannedRounds, roundCloseOutcome, shiftWatch } from './gate.rules';
import { emitAfterCommit, nodeNames, notifyAfterCommit, societyCtx, userNames } from './gate.shared';
import { ROUND_OPEN, roundMachine, shiftMachine } from './gate.state';
import type { PatrolPlan } from './gate.types';

/**
 * Part 17.1 jobs of 9.1: `patrol-schedule` (every 30 minutes, BR-17-47), `patrol-close` (every 5 minutes, BR-17-49), `shift-watch` (every 15 minutes,
 * BR-17-12), `device-offline-check` (every 10 minutes). Each scans every society, skips societies whose state forbids the tag (module 05) and re-reads
 * every row under a lock before changing it (safe to run twice).
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const allowed = new Map<string, boolean>();
async function may(societyId: number, job: keyof typeof JOB_TAG): Promise<boolean> {
  const k = `${job}:${societyId}`;
  if (!allowed.has(k)) allowed.set(k, await societyAllowed(societyId, JOB_TAG[job]));
  return allowed.get(k)!;
}

/** BR-17-47 for one society: SCHEDULED rounds of its active plans starting in the next 24 hours; returns how many were new (reruns add none). */
export async function scheduleSocietyRounds(
  societyId: number,
  plans: PatrolPlan[],
  at = now(),
): Promise<number> {
  const want = plannedRounds(plans, at);
  if (!want.length) return 0;
  const before = await PatrolRound.count({ where: { societyId } });
  await PatrolRound.bulkCreate(
    want.map(r => ({
      societyId,
      planKey: r.planKey,
      planName: r.planName,
      scheduledStart: r.scheduledStart,
      windowEnd: r.windowEnd,
      ordered: r.ordered,
      checkpointIds: r.checkpointIds,
      expectedCount: r.checkpointIds.length,
      startedAt: null,
      startedByUserId: null,
      completedAt: null,
      closedAt: null,
      missedCheckpointIds: null,
      missedAlertSentAt: null,
      createdBy: null,
      updatedBy: null,
    })),
    { ignoreDuplicates: true },
  );
  return (await PatrolRound.count({ where: { societyId } })) - before;
}

/** BR-17-47: SCHEDULED rounds for the next 24 hours of every active plan (the unique `(societyId, planKey, scheduledStart)` makes reruns harmless). */
export async function runPatrolSchedule(at = now()): Promise<number> {
  allowed.clear();
  const rows = await SocietySetting.findAll({ where: { settingKey: SETTING.patrolPlans } });
  let created = 0;
  for (const row of rows) {
    const plans = (row.valueJson as PatrolPlan[] | null) ?? [];
    if (!plans.length || !(await may(row.societyId, JOBS.patrolSchedule))) continue;
    if (!(await entitlements.isFeatureOn(row.societyId, ENT.patrol as never))) continue;
    created += await scheduleSocietyRounds(row.societyId, plans, at);
  }
  return created;
}

/** BR-17-49: open rounds whose window ended become PARTIAL or MISSED with `missedCheckpointIds`; `gate.patrol_round_missed` to guard editors. */
export async function runPatrolClose(at = now()): Promise<number> {
  allowed.clear();
  const due = await PatrolRound.findAll({
    where: { status: { [Op.in]: ROUND_OPEN }, windowEnd: { [Op.lte]: at } },
    attributes: ['id', 'societyId'],
    order: [['id', 'ASC']],
  });
  let closed = 0;
  for (const d of due) {
    if (!(await may(d.societyId, JOBS.patrolClose))) continue;
    const ctx = await societyCtx(d.societyId, 'gate:patrol-close');
    const done = await sequelize.transaction(async t => {
      const r = await PatrolRound.findByPk(d.id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!r || !ROUND_OPEN.includes(r.status) || r.windowEnd.getTime() > at.getTime()) return false;
      const scans = await PatrolScan.findAll({
        where: { roundId: r.id, isValid: true },
        attributes: ['checkpointId'],
        transaction: t,
      });
      const outcome = roundCloseOutcome(
        r.checkpointIds,
        scans.map(s => s.checkpointId),
      );
      const from = r.status;
      r.status = roundMachine.assert(
        r.status,
        outcome.status === 'PARTIAL' ? 'CLOSE_PARTIAL' : 'CLOSE_MISSED',
      );
      r.closedAt = at;
      r.missedCheckpointIds = outcome.missedCheckpointIds;
      r.missedAlertSentAt = at;
      r.version += 1;
      await r.save({ transaction: t });
      await audit(
        ctx,
        {
          action: AUDIT.roundClosed,
          entityType: ENTITY.patrolRound,
          entityId: r.id,
          entityLabel: r.planName,
          before: { status: from },
          after: { status: r.status, missed: outcome.missedCheckpointIds.length },
          societyId: r.societyId,
        },
        t,
      );
      notifyAfterCommit(
        t,
        NOTIFY.patrolRoundMissed,
        [{ permission: PERM.guardsEdit }],
        {
          roundId: r.id,
          planName: r.planName,
          status: r.status,
          missedCount: outcome.missedCheckpointIds.length,
          expectedCount: r.expectedCount,
          scheduledStart: r.scheduledStart.toISOString(),
        },
        { societyId: r.societyId },
      );
      const payload = {
        roundId: r.id,
        status: r.status,
        validScanCount: r.validScanCount,
        expectedCount: r.expectedCount,
      };
      emitAfterCommit(t, roomGate(r.societyId), RT.patrolUpdated, payload);
      emitAfterCommit(t, roomAdmin(r.societyId), RT.patrolUpdated, payload);
      return true;
    });
    if (done) closed += 1;
  }
  return closed;
}

/** BR-17-12: ON_DUTY shifts older than 14 hours end with TIMEOUT; SCHEDULED shifts 60 minutes past `plannedStart` become MISSED (`gate.shift_missed`). */
export async function runShiftWatch(at = now()): Promise<{ timedOut: number; missed: number }> {
  allowed.clear();
  const rows = await GuardShift.findAll({
    where: {
      [Op.or]: [
        { status: 'ON_DUTY', startedAt: { [Op.lte]: new Date(at.getTime() - 14 * HOUR) } },
        { status: 'SCHEDULED', plannedStart: { [Op.lte]: new Date(at.getTime() - 60 * MIN) } },
      ],
    },
    attributes: ['id', 'societyId'],
    order: [['id', 'ASC']],
  });
  const out = { timedOut: 0, missed: 0 };
  for (const d of rows) {
    if (!(await may(d.societyId, JOBS.shiftWatch))) continue;
    const ctx = await societyCtx(d.societyId, 'gate:shift-watch');
    await sequelize.transaction(async t => {
      const s = await GuardShift.findByPk(d.id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!s) return;
      const decision = shiftWatch(s, at);
      if (decision === 'TIMEOUT') {
        await endShiftCore(ctx, s, 'TIMEOUT', t);
        out.timedOut += 1;
      } else if (decision === 'MISSED') {
        s.status = shiftMachine.assert(s.status, 'MISS');
        s.version += 1;
        await s.save({ transaction: t });
        await audit(
          ctx,
          {
            action: AUDIT.shiftMissed,
            entityType: ENTITY.guardShift,
            entityId: s.id,
            before: { status: 'SCHEDULED' },
            after: { status: 'MISSED' },
            societyId: s.societyId,
          },
          t,
        );
        const guard = await userNames([s.guardUserId], t);
        const gate = s.gateNodeId ? await nodeNames(s.societyId, [s.gateNodeId], t) : null;
        notifyAfterCommit(
          t,
          NOTIFY.shiftMissed,
          [{ permission: PERM.guardsEdit }],
          {
            shiftId: s.id,
            guardName: guard.get(s.guardUserId) ?? 'Guard',
            gateName: (s.gateNodeId && gate?.get(s.gateNodeId)) || 'the gate',
            plannedStart: s.plannedStart?.toISOString(),
          },
          { societyId: s.societyId },
        );
        const payload = { shiftId: s.id, guardUserId: s.guardUserId, status: s.status };
        emitAfterCommit(t, roomGate(s.societyId), RT.shiftUpdated, payload);
        emitAfterCommit(t, roomAdmin(s.societyId), RT.shiftUpdated, payload);
        out.missed += 1;
      }
    });
  }
  return out;
}

/** ACTIVE devices with an ON_DUTY shift and no heartbeat for 15 minutes: `gate.device_offline` once per outage (`offlineAlertedAt`). */
export async function runDeviceOfflineCheck(at = now()): Promise<number> {
  allowed.clear();
  const cutoff = new Date(at.getTime() - 15 * MIN);
  const devices = await GuardDevice.findAll({
    where: {
      status: 'ACTIVE',
      offlineAlertedAt: null,
      [Op.or]: [{ lastSeenAt: null }, { lastSeenAt: { [Op.lte]: cutoff } }],
    },
    attributes: ['id', 'societyId', 'name', 'lastSeenAt'],
  });
  let sent = 0;
  for (const d of devices) {
    if (!(await may(d.societyId, JOBS.deviceOfflineCheck))) continue;
    const onDuty = await GuardShift.count({
      where: { societyId: d.societyId, startDeviceId: d.id, status: 'ON_DUTY' },
    });
    if (!onDuty) continue;
    await sequelize.transaction(async t => {
      const [n] = await GuardDevice.update(
        { offlineAlertedAt: at },
        { where: { id: d.id, status: 'ACTIVE', offlineAlertedAt: null }, transaction: t },
      );
      if (!n) return;
      notifyAfterCommit(
        t,
        NOTIFY.deviceOffline,
        [{ permission: PERM.guardsEdit }],
        { deviceId: d.id, deviceName: d.name, lastSeenAt: d.lastSeenAt?.toISOString() },
        { societyId: d.societyId },
      );
      sent += 1;
    });
  }
  return sent;
}

const safely = (name: string, fn: () => Promise<unknown>) => async () => {
  try {
    await fn();
  } catch (err) {
    logger.error({ err, job: name }, 'gate job failed');
    throw err;
  }
};

/** One line in `gate.jobs.ts` registers the four 17.1 processors and their schedules. */
export function registerDevicesShiftsPatrolJobs(): void {
  registerProcessor(
    GATE_QUEUE,
    JOBS.patrolSchedule,
    safely(JOBS.patrolSchedule, () => runPatrolSchedule()),
  );
  registerRepeatable(GATE_QUEUE, JOBS.patrolSchedule, { everyMs: 30 * MIN });
  registerProcessor(
    GATE_QUEUE,
    JOBS.patrolClose,
    safely(JOBS.patrolClose, () => runPatrolClose()),
  );
  registerRepeatable(GATE_QUEUE, JOBS.patrolClose, { everyMs: 5 * MIN });
  registerProcessor(
    GATE_QUEUE,
    JOBS.shiftWatch,
    safely(JOBS.shiftWatch, () => runShiftWatch()),
  );
  registerRepeatable(GATE_QUEUE, JOBS.shiftWatch, { everyMs: 15 * MIN });
  registerProcessor(
    GATE_QUEUE,
    JOBS.deviceOfflineCheck,
    safely(JOBS.deviceOfflineCheck, () => runDeviceOfflineCheck()),
  );
  registerRepeatable(GATE_QUEUE, JOBS.deviceOfflineCheck, { everyMs: 10 * MIN });
}
