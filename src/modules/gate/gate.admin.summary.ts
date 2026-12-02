import { Op, QueryTypes } from 'sequelize';
import { Delivery, PatrolRound, SosAlert, Visitor, VisitorEntry, sequelize } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { entitlements } from '../subscriptions/subscriptions.public';
import { ENT, SOS_OPEN } from './gate.constants';
import { listOnDuty } from './gate.guards.core';
import { nodeNames, societyIdOf, unitLabels } from './gate.shared';
import { todayRange } from './gate.admin.shared';

/** `GET /visitors/summary` (8.11.4): KPIs, guards on duty, open SOS and the latest visitors inside. */

const DAY = 86_400_000;
const pct = (num: number, den: number): number | null => (den > 0 ? Math.round((100 * num) / den) : null);

/** 7-day patrol compliance: valid scans ÷ expected checkpoints of the rounds scheduled in the window (`null` without patrol or rounds). */
export async function patrolScanPct(societyId: number, from: Date, to: Date): Promise<number | null> {
  const [r] = await sequelize.query<{ valid: string | null; expected: string | null }>(
    `SELECT SUM(validScanCount) AS valid, SUM(expectedCount) AS expected FROM patrol_rounds
      WHERE societyId = ? AND scheduledStart >= ? AND scheduledStart < ? AND status <> 'SCHEDULED'`,
    { replacements: [societyId, from, to], type: QueryTypes.SELECT },
  );
  return pct(Number(r?.valid ?? 0), Number(r?.expected ?? 0));
}

/** Per guard: valid scans by the guard ÷ expected checkpoints of the rounds the guard started, last 7 days. */
async function guardPatrolPct(
  societyId: number,
  userIds: number[],
  from: Date,
): Promise<Map<number, number | null>> {
  const out = new Map<number, number | null>();
  if (!userIds.length) return out;
  const rounds = await PatrolRound.findAll({
    where: { societyId, startedByUserId: { [Op.in]: userIds }, startedAt: { [Op.gte]: from } },
    attributes: ['id', 'startedByUserId', 'expectedCount'],
  });
  const scans = rounds.length
    ? await sequelize.query<{ guardUserId: number; n: string }>(
        `SELECT guardUserId, COUNT(*) AS n FROM patrol_scans
          WHERE societyId = ? AND isValid = 1 AND roundId IN (?) AND guardUserId IN (?) GROUP BY guardUserId`,
        { replacements: [societyId, rounds.map(r => r.id), userIds], type: QueryTypes.SELECT },
      )
    : [];
  const valid = new Map(scans.map(s => [Number(s.guardUserId), Number(s.n)]));
  for (const u of userIds) {
    const expected = rounds.filter(r => r.startedByUserId === u).reduce((a, r) => a + r.expectedCount, 0);
    out.set(u, pct(valid.get(u) ?? 0, expected));
  }
  return out;
}

export async function visitorSummary(ctx: Ctx) {
  const societyId = societyIdOf(ctx);
  const at = now();
  const today = todayRange(at);
  const todayWhere = { [Op.gte]: today.from, [Op.lt]: today.to };
  const insideNow = await VisitorEntry.count({ where: { societyId, status: 'INSIDE' } });
  const waitingNow = await VisitorEntry.count({ where: { societyId, status: 'WAITING' } });
  const entriesToday = await VisitorEntry.count({
    where: { societyId, createdAt: todayWhere, status: { [Op.ne]: 'CANCELLED' } },
  });
  const deliveryEntries = await VisitorEntry.count({
    where: { societyId, createdAt: todayWhere, visitorType: 'DELIVERY', status: { [Op.ne]: 'CANCELLED' } },
  });
  const parcelsToday = await Delivery.count({ where: { societyId, receivedAt: todayWhere } });
  const parcelsAtGate = await Delivery.count({ where: { societyId, status: 'AT_GATE' } });
  const weekAgo = new Date(at.getTime() - 7 * DAY);
  const patrolOn = await entitlements.isFeatureOn(societyId, ENT.patrol as never);
  const patrolCompliancePct = patrolOn ? await patrolScanPct(societyId, weekAgo, at) : null;

  const onDuty = await listOnDuty(societyId);
  const gates = await nodeNames(
    societyId,
    onDuty.map(g => g.gateNodeId),
  );
  const guardPct = patrolOn
    ? await guardPatrolPct(
        societyId,
        onDuty.map(g => g.userId),
        weekAgo,
      )
    : new Map<number, number | null>();
  const guardsOnDuty = onDuty.map(g => ({
    userId: g.userId,
    name: g.name,
    gate: g.gateNodeId ? (gates.get(g.gateNodeId) ?? null) : null,
    gateNodeId: g.gateNodeId,
    since: g.since,
    patrolPct: guardPct.get(g.userId) ?? null,
  }));

  const sos = await SosAlert.findAll({
    where: { societyId, status: { [Op.in]: [...SOS_OPEN] } },
    order: [['createdAt', 'DESC']],
    limit: 20,
  });
  const sosUnits = await unitLabels(
    societyId,
    sos.map(s => s.unitId),
  );
  const sosNodes = await nodeNames(
    societyId,
    sos.map(s => s.locationNodeId),
  );
  const openSos = sos.map(s => ({
    id: s.id,
    category: s.category,
    status: s.status,
    unitLabel: s.unitId ? (sosUnits.get(s.unitId) ?? null) : null,
    locationName: s.locationNodeId ? (sosNodes.get(s.locationNodeId) ?? null) : null,
    createdAt: s.createdAt,
  }));

  const latest = await VisitorEntry.findAll({
    where: { societyId, status: 'INSIDE' },
    order: [
      ['checkedInAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: 5,
  });
  const visitors = await Visitor.findAll({
    where: { id: { [Op.in]: latest.map(e => e.visitorId) } },
    attributes: ['id', 'name'],
  });
  const vNames = new Map(visitors.map(v => [v.id, v.name]));
  const labels = await unitLabels(
    societyId,
    latest.map(e => e.unitId),
  );
  const latestInside = latest.map(e => ({
    entryId: e.id,
    visitorName: vNames.get(e.visitorId) ?? 'Visitor',
    unitLabel: e.unitId ? (labels.get(e.unitId) ?? null) : null,
    visitorType: e.visitorType,
    purpose: e.purpose,
    checkedInAt: e.checkedInAt,
  }));

  return {
    insideNow,
    entriesToday,
    deliveriesToday: deliveryEntries + parcelsToday,
    waitingNow,
    parcelsAtGate,
    patrolCompliancePct,
    guardsOnDuty,
    openSos,
    latestInside,
  };
}
