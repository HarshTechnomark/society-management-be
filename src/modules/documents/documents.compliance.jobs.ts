import { ComplianceItem, ComplianceOccurrence } from '../../models';
import { now } from '../../lib/clock';
import { entitlements } from '../subscriptions/subscriptions.public';
import type { Recipient } from '../communication/communication.public';
import {
  emitCounts,
  generateOccurrences,
  isOpen,
  occurrenceData,
  statusByDate,
} from './documents.compliance.core';
import { AUDIT, ENT, ENTITY, JOBS, NOTIFY, PERM } from './documents.constants';
import { daysBetween } from './documents.calc';
import { setJobSlot } from './documents.jobs';
import {
  auditDoc,
  docTx,
  documentsSettings,
  notifyAfterCommit,
  societyCtx,
  todayOf,
} from './documents.shared';

/**
 * Part 23.5 jobs (9.1, queue `documents`): `compliance:generate` (BR-23-63) and `compliance:status-sweep` (BR-23-64..66). Both work on ACTIVE
 * items only (a PAUSED item gets no occurrences, reminders or escalation) and re-read every row under lock, so a second run does nothing.
 * Status changes and reminder bookkeeping by the sweep do not bump `version` (the state an editor holds stays valid).
 */

/** BR-23-63: create the missing occurrences of every ACTIVE non-SOURCE item. Returns the number created. */
export async function generateForSociety(societyId: number): Promise<number> {
  const ctx = await societyCtx(societyId, JOBS.complianceGenerate);
  const today = todayOf(ctx);
  const ids = (
    await ComplianceItem.findAll({
      where: { societyId, status: 'ACTIVE' },
      attributes: ['id', 'recurrence'],
      order: [['id', 'ASC']],
    })
  )
    .filter(i => i.recurrence !== 'SOURCE')
    .map(i => i.id);
  let created = 0;
  for (const id of ids)
    created += await docTx(async t => {
      const item = await ComplianceItem.findOne({
        where: { id, societyId },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!item || item.status !== 'ACTIVE') return 0;
      const n = await generateOccurrences(item, today, null, t);
      if (n) await emitCounts(societyId, today, t);
      return n;
    });
  return created;
}

/** BR-23-65 recipients: owner and backup, else every holder of `documents.compliance.edit`. */
const remindees = (item: ComplianceItem): Recipient[] => {
  const ids = [item.ownerUserId, item.backupUserId].filter((x): x is number => !!x);
  return ids.length ? ids.map(userId => ({ userId })) : [{ permission: PERM.complianceEdit }];
};

/** BR-23-64..66 for one society: statuses, `compliance.due_soon` once per reminder day, `compliance.overdue` once, escalation once per level. */
export async function sweepSociety(societyId: number): Promise<{ changed: number; notified: number }> {
  const ctx = await societyCtx(societyId, JOBS.complianceSweep);
  const today = todayOf(ctx);
  const settings = await documentsSettings(societyId);
  const escalations = await entitlements.isFeatureOn(societyId, ENT.escalations as never);
  const occIds = (
    await ComplianceOccurrence.findAll({
      where: { societyId, status: ['UPCOMING', 'DUE', 'OVERDUE'] },
      attributes: ['id'],
      order: [['id', 'ASC']],
    })
  ).map(o => o.id);
  let changed = 0;
  let notified = 0;
  let statusMoved = false;
  for (const id of occIds) {
    await docTx(async t => {
      const occ = await ComplianceOccurrence.findOne({ where: { id, societyId }, transaction: t });
      if (!occ) return;
      const item = await ComplianceItem.findOne({
        where: { id: occ.itemId, societyId },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!item || item.status !== 'ACTIVE') return;
      const o = await ComplianceOccurrence.findOne({ where: { id }, transaction: t, lock: t.LOCK.UPDATE });
      if (!o || !isOpen(o.status)) return;
      const patch: Record<string, unknown> = {};
      const status = statusByDate(o.dueDate, item.leadDays, today);
      if (status !== o.status) {
        patch.status = status;
        statusMoved = true;
      }
      const left = daysBetween(today, o.dueDate);
      const data = (extra: Record<string, unknown> = {}) => occurrenceData(o, item.title, extra);
      // BR-23-65 reminders (before or on the due date): the smallest reminder day reached that is below the last one sent
      if (left >= 0) {
        const reached = (item.reminderDays ?? [])
          .map(Number)
          .filter(d => left <= d && (o.lastReminderOffset === null || d < o.lastReminderOffset));
        if (reached.length) {
          const d = Math.min(...reached);
          patch.lastReminderOffset = d;
          notifyAfterCommit(t, NOTIFY.complianceDueSoon, remindees(item), data({ daysLeft: left }), {
            societyId,
          });
          notified++;
        }
      }
      // BR-23-65 overdue once
      if (left < 0 && !o.overdueNotifiedAt) {
        patch.overdueNotifiedAt = now();
        notifyAfterCommit(t, NOTIFY.complianceOverdue, remindees(item), data({ daysLeft: left }), {
          societyId,
        });
        notified++;
      }
      // BR-23-66 escalation (Standard): Secretary, then Chairman, each level once
      if (left < 0 && escalations) {
        const late = -left;
        let level = o.escalationLevel ?? 0;
        const from = level;
        if (level < 1 && late >= settings.escalateSecretaryDays) {
          level = 1;
          notifyAfterCommit(t, NOTIFY.complianceEscalated, [{ roleKey: 'secretary' }], data({ level: 1 }), {
            societyId,
          });
          notified++;
        }
        if (level < 2 && late >= settings.escalateChairmanDays) {
          level = 2;
          notifyAfterCommit(t, NOTIFY.complianceEscalated, [{ roleKey: 'chairman' }], data({ level: 2 }), {
            societyId,
          });
          notified++;
        }
        if (level !== from) {
          patch.escalationLevel = level;
          await auditDoc(ctx, t, {
            action: AUDIT.occurrenceEscalated,
            entityType: ENTITY.occurrence,
            entityId: o.id,
            entityLabel: `${item.title} · ${o.periodLabel}`,
            before: { escalationLevel: from },
            after: { escalationLevel: level, daysOverdue: late },
          });
        }
      }
      if (Object.keys(patch).length) {
        await o.update(patch, { transaction: t });
        changed++;
      }
    });
  }
  if (statusMoved) await docTx(t => emitCounts(societyId, today, t));
  return { changed, notified };
}

let registered = false;
/** Fills the two slots (README rule 7; one line in `registerDocumentsJobs`). Idempotent. */
export function registerComplianceJobs(): void {
  if (registered) return;
  registered = true;
  setJobSlot(JOBS.complianceGenerate, async societyId => {
    await generateForSociety(societyId);
  });
  setJobSlot(JOBS.complianceSweep, async societyId => {
    await sweepSociety(societyId);
  });
}
