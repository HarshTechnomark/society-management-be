import { now } from '../../lib/clock';
import { AUDIT, APPROVAL_TYPE, ENTITY, JOBS, NOTIFY, PERM } from './documents.constants';
import { setJobSlot } from './documents.jobs';
import { setEnsureSeededStep } from './documents.seed';
import { auditDoc, docTx, selectRows, societyCtx, todayOf } from './documents.shared';
import { ensureRulesSeeded } from './documents.rulebook.service';
import { dateText, lockViolation, toFlat, toStaff } from './documents.violations.core';

/**
 * Part 23.4 job `rules:sync-fines` (daily 04:00, BR-23-59): FINED violations whose fine invoice is PAID or CANCELLED and that have no open
 * approval become CLOSED; NOTICE_SENT violations without a response whose reply date has passed alert the `documents.rules.edit` holders
 * once (module 16 `dedupeKey` per violation). Each row is re-read under lock, so a second run does nothing (BR-01-14).
 */
export async function syncFines(societyId: number): Promise<{ closed: number[]; overdue: number[] }> {
  const ctx = await societyCtx(societyId, 'rules:sync-fines');
  const today = todayOf(ctx);
  const due = await selectRows<{ id: number }>(
    `SELECT rv.id FROM rule_violations rv
       JOIN invoices i ON i.id = rv.invoiceId
      WHERE rv.societyId = :societyId AND rv.status = 'FINED' AND i.status IN ('PAID', 'CANCELLED')
        AND NOT EXISTS (SELECT 1 FROM approval_requests a WHERE a.societyId = rv.societyId AND a.type = :type
                         AND a.entityId = rv.id AND a.status IN ('PENDING', 'CHANGES_REQUESTED'))
      ORDER BY rv.id`,
    { societyId, type: APPROVAL_TYPE.fineWaiver },
  );
  const closed: number[] = [];
  for (const { id } of due)
    await docTx(async t => {
      const row = await lockViolation(societyId, Number(id), t);
      if (row.status !== 'FINED') return;
      await row.update(
        { status: 'CLOSED', closedAt: now(), version: Number(row.version) + 1, updatedBy: null },
        { transaction: t },
      );
      await auditDoc(ctx, t, {
        action: AUDIT.violationClosed,
        entityType: ENTITY.violation,
        entityId: Number(row.id),
        before: { status: 'FINED' },
        after: { status: 'CLOSED' },
      });
      await toFlat(t, row, null);
      closed.push(Number(row.id));
    });
  const late = await selectRows<{ id: number }>(
    `SELECT id FROM rule_violations
      WHERE societyId = :societyId AND status = 'NOTICE_SENT' AND respondedAt IS NULL AND responseDueOn < :today
      ORDER BY id`,
    { societyId, today },
  );
  const overdue: number[] = [];
  for (const { id } of late)
    await docTx(async t => {
      const row = await lockViolation(societyId, Number(id), t);
      if (row.status !== 'NOTICE_SENT' || row.respondedAt) return;
      await toStaff(
        t,
        row,
        NOTIFY.responseOverdue,
        [{ permission: PERM.rulesEdit }],
        { responseDueOn: dateText(row.responseDueOn!) },
        `${NOTIFY.responseOverdue}:${row.id}`,
      );
      overdue.push(Number(row.id));
    });
  return { closed, overdue };
}

/** Called once from `registerDocumentsJobs()`: the job slot and the `rules` step of `documents.ensureSeeded`. */
export function registerRulebookJobs(): void {
  setJobSlot(JOBS.syncFines, async sid => void (await syncFines(sid)));
  setEnsureSeededStep('rules', async (sid, t) => void (await ensureRulesSeeded(sid, t)));
}
