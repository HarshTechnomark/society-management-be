import { Op, QueryTypes } from 'sequelize';
import { DomesticHelp, DomesticHelpUnit, sequelize } from '../../models';
import { logger } from '../../lib/logger';
import { registerProcessor, registerRepeatable } from '../../lib/queue';
import type { Ctx } from '../../types/context';
import {
  AUDIT,
  ENTITY,
  JOBS,
  JOB_SCHEDULE,
  OPEN_LINK_STATUSES,
  STAFF_QUEUE,
  type EndReason,
  type StaffJob,
} from './staff.constants';
import { endLinkCore } from './staff.helps.core';
import { jobMayRun } from './staff.jobs';
import { recomputeRating } from './staff.reviews.service';
import { auditStaff, snapshot, societyCtx, staffTx, todayOf } from './staff.shared';

/**
 * Part 20.2 jobs of queue `staff` (9.1): `help-link-reconcile` (00:45, BR-20-20 ended adders and archived units, BR-20-19 INACTIVE repair) and
 * `rating-refresh` (03:10, BR-20-52 ageing of the 365-day window). Each walks the societies with candidate rows, skips the ones `jobMayRun` stops,
 * and changes each row in its own transaction after re-reading it under lock (status guards make reruns no-ops). Each returns the rows changed.
 */
const RUN_SOCIETIES_MAX = 10_000;
async function societiesWith(sql: string, replacements: Record<string, unknown> = {}): Promise<number[]> {
  const rows = await sequelize.query<{ societyId: number }>(`${sql} LIMIT ${RUN_SOCIETIES_MAX}`, {
    replacements,
    type: QueryTypes.SELECT,
  });
  return rows.map(r => Number(r.societyId));
}
async function perSociety(
  job: StaffJob,
  ids: number[],
  fn: (ctx: Ctx, societyId: number) => Promise<number>,
): Promise<number> {
  let done = 0;
  for (const societyId of ids) {
    try {
      if (!(await jobMayRun(societyId, job))) continue;
      done += await fn(await societyCtx(societyId, `staff:${job}`), societyId);
    } catch (err) {
      logger.error({ err, societyId, job }, `staff:${job} failed for a society`);
    }
  }
  return done;
}

// ------------------------------------------------------------------ help-link-reconcile (BR-20-20, BR-20-19)
export async function runHelpLinkReconcile(): Promise<number> {
  const open = [...OPEN_LINK_STATUSES];
  const ids = await societiesWith(
    `SELECT DISTINCT societyId FROM domestic_help_units WHERE status IN (:open)
     UNION SELECT DISTINCT societyId FROM domestic_helps WHERE status = 'ACTIVE' AND deletedAt IS NULL`,
    { open },
  );
  return perSociety(JOBS.helpLinkReconcile, ids, async (ctx, societyId) => {
    const today = todayOf(ctx);
    const rows = await sequelize.query<{ id: number; reason: EndReason }>(
      `SELECT l.id, 'UNIT_ARCHIVED' AS reason FROM domestic_help_units l JOIN units u ON u.id = l.unitId
        WHERE l.societyId = :societyId AND l.status IN (:open) AND u.status = 'ARCHIVED'
       UNION
       SELECT l.id, 'ADDER_LEFT_UNIT' AS reason FROM domestic_help_units l JOIN units u ON u.id = l.unitId
        WHERE l.societyId = :societyId AND l.status IN (:open) AND u.status <> 'ARCHIVED' AND l.addedVia = 'RESIDENT'
          AND NOT EXISTS (SELECT 1 FROM unit_residents ur JOIN residents r ON r.id = ur.residentId
                WHERE ur.societyId = l.societyId AND ur.unitId = l.unitId AND r.userId = l.addedByUserId
                  AND ur.fromDate <= :today AND (ur.toDate IS NULL OR ur.toDate >= :today))
       ORDER BY id`,
      { replacements: { societyId, open, today }, type: QueryTypes.SELECT },
    );
    let n = 0;
    for (const r of rows) {
      try {
        const changed = await staffTx(async t => {
          const l = await DomesticHelpUnit.findOne({
            where: { id: Number(r.id), societyId },
            attributes: ['id', 'status'],
            transaction: t,
          });
          if (!l || !(OPEN_LINK_STATUSES as readonly string[]).includes(l.status)) return false;
          await endLinkCore(ctx, l.id, { endReason: r.reason, endedByUserId: null, notifyOthers: true }, t);
          return true;
        });
        if (changed) n++;
      } catch (err) {
        logger.error({ err, societyId, linkId: r.id }, 'staff:help-link-reconcile row failed');
      }
    }
    // BR-20-19 repair: ACTIVE help without a non-ended link → INACTIVE
    const orphans = await sequelize.query<{ id: number }>(
      `SELECT h.id FROM domestic_helps h WHERE h.societyId = :societyId AND h.status = 'ACTIVE' AND h.deletedAt IS NULL
         AND NOT EXISTS (SELECT 1 FROM domestic_help_units l WHERE l.domesticHelpId = h.id AND l.status IN (:open))`,
      { replacements: { societyId, open }, type: QueryTypes.SELECT },
    );
    for (const o of orphans) {
      try {
        const changed = await staffTx(async t => {
          const h = await DomesticHelp.findOne({
            where: { id: Number(o.id), societyId },
            transaction: t,
            lock: t.LOCK.UPDATE,
          });
          if (!h || h.status !== 'ACTIVE') return false;
          const left = await DomesticHelpUnit.count({
            where: { societyId, domesticHelpId: h.id, status: { [Op.in]: open } },
            transaction: t,
          });
          if (left) return false;
          const before = snapshot(h);
          await h.update({ status: 'INACTIVE', version: h.version + 1 }, { transaction: t });
          await auditStaff(ctx, t, {
            action: AUDIT.helpInactivated,
            entityType: ENTITY.help,
            entityId: h.id,
            entityLabel: h.name,
            before,
            after: snapshot(h),
          });
          return true;
        });
        if (changed) n++;
      } catch (err) {
        logger.error({ err, societyId, helpId: o.id }, 'staff:help-link-reconcile help failed');
      }
    }
    return n;
  });
}

// ------------------------------------------------------------------ rating-refresh (BR-20-52)
export async function runRatingRefresh(): Promise<number> {
  const ids = await societiesWith(
    `SELECT DISTINCT societyId FROM domestic_help_units WHERE reviewStatus = 'PUBLISHED'
     UNION SELECT DISTINCT societyId FROM domestic_helps WHERE ratingCount > 0`,
  );
  return perSociety(JOBS.ratingRefresh, ids, async (_ctx, societyId) => {
    const helps = await sequelize.query<{ id: number }>(
      `SELECT DISTINCT domesticHelpId AS id FROM domestic_help_units WHERE societyId = :societyId AND reviewStatus = 'PUBLISHED'
       UNION SELECT id FROM domestic_helps WHERE societyId = :societyId AND ratingCount > 0`,
      { replacements: { societyId }, type: QueryTypes.SELECT },
    );
    let n = 0;
    for (const h of helps) {
      try {
        if (await staffTx(t => recomputeRating(t, Number(h.id)))) n++;
      } catch (err) {
        logger.error({ err, societyId, helpId: h.id }, 'staff:rating-refresh help failed');
      }
    }
    return n;
  });
}

export function registerHelpJobs(): void {
  registerProcessor(STAFF_QUEUE, JOBS.helpLinkReconcile, async () => runHelpLinkReconcile());
  registerProcessor(STAFF_QUEUE, JOBS.ratingRefresh, async () => runRatingRefresh());
  registerRepeatable(STAFF_QUEUE, JOBS.helpLinkReconcile, JOB_SCHEDULE[JOBS.helpLinkReconcile]);
  registerRepeatable(STAFF_QUEUE, JOBS.ratingRefresh, JOB_SCHEDULE[JOBS.ratingRefresh]);
}
