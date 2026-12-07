import { Vendor, VendorContract } from '../../models';
import { logger } from '../../lib/logger';
import { members, usersWithPermission } from '../access-control/access-control.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import { AUDIT, ENT, ENTITY, JOBS, NOTIFY, PERM } from './vendors.constants';
import { reminderList } from './vendors.contracts.service';
import {
  auditVendors,
  notifyAfterCommit,
  selectRows,
  societyCtx,
  todayOf,
  vendorsTx,
} from './vendors.shared';
import { daysBetween } from './vendors.time';
import { vendorsJobMayRun } from './vendors.vendors.jobs';

/**
 * `vendors:contract-reminders` (9.1, daily 09:00). Per society: ACTIVE contracts whose `endDate` has passed become EXPIRED (BR-21-18, always,
 * audit `vendors.contract.expired`, notify `vendors.contract_expired`); the others get `vendors.contract_expiring` for the smallest reminder day `d`
 * with `endDate − today ≤ d` that is below `lastReminderDays` (BR-21-17; needs `procurement.renewal_reminders`), then `lastReminderDays = d`.
 * One transaction per contract with the row locked; status and `lastReminderDays` are re-checked under the lock, so a rerun sends nothing new.
 */

/** BR-21-17: the reminder day due today, or null. `days` in any order. */
export function reminderDue(days: number[], daysLeft: number, last: number | null): number | null {
  const due = days.filter(d => daysLeft <= d && (last == null || d < last)).sort((a, b) => a - b);
  return due[0] ?? null;
}

async function recipientsOf(societyId: number): Promise<{ userId: number }[]> {
  const byRole = await members.listForSociety(societyId, {
    roleKeys: ['treasurer', 'secretary'],
    statuses: ['ACTIVE'],
  });
  const ids = new Set<number>([
    ...(await usersWithPermission(societyId, PERM.vendorsEdit)),
    ...byRole.map(m => m.userId),
  ]);
  return [...ids].map(userId => ({ userId }));
}

export interface ContractRunResult {
  expired: number;
  reminders: number;
}

export async function contractRemindersForSociety(societyId: number): Promise<ContractRunResult> {
  const out: ContractRunResult = { expired: 0, reminders: 0 };
  if (!(await vendorsJobMayRun(societyId, JOBS.contractReminders))) return out;
  const ctx = await societyCtx(societyId, `vendors:${JOBS.contractReminders}`);
  const today = todayOf(ctx);
  const remindOn = await entitlements.isFeatureOn(societyId, ENT.renewalReminders as never);
  const rows = await VendorContract.findAll({
    where: { societyId, status: 'ACTIVE' },
    attributes: ['id'],
    order: [
      ['endDate', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  if (!rows.length) return out;
  const recipients = await recipientsOf(societyId);
  for (const { id } of rows) {
    try {
      await vendorsTx(async t => {
        const c = await VendorContract.findOne({
          where: { id, societyId },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        if (!c || c.status !== 'ACTIVE') return;
        const vendor = await Vendor.findOne({
          where: { id: c.vendorId },
          attributes: ['legalName', 'tradeName'],
          paranoid: false,
          transaction: t,
        });
        const vendorName = vendor?.tradeName || vendor?.legalName || 'The vendor';
        if (c.endDate < today) {
          c.status = 'EXPIRED';
          c.version += 1;
          c.updatedBy = null;
          await c.save({ transaction: t });
          await auditVendors(ctx, t, {
            action: AUDIT.contractExpired,
            entityType: ENTITY.contract,
            entityId: c.id,
            entityLabel: c.title,
            before: { status: 'ACTIVE' },
            after: { status: 'EXPIRED', endDate: c.endDate },
          });
          notifyAfterCommit(
            t,
            NOTIFY.contractExpired,
            recipients,
            { vendorName, title: c.title, endDate: c.endDate },
            {
              societyId,
              sourceType: ENTITY.contract,
              sourceId: c.id,
              dedupeKey: `vendors:contract-expired:${c.id}`,
            },
          );
          out.expired += 1;
          return;
        }
        if (!remindOn) return;
        const left = daysBetween(today, c.endDate);
        const d = reminderDue(reminderList(c.reminderDays), left, c.lastReminderDays ?? null);
        if (d == null) return;
        // a maintained column: no version bump
        await VendorContract.update({ lastReminderDays: d }, { where: { id: c.id }, transaction: t });
        notifyAfterCommit(
          t,
          NOTIFY.contractExpiring,
          recipients,
          { vendorName, title: c.title, endDate: c.endDate, days: left },
          {
            societyId,
            sourceType: ENTITY.contract,
            sourceId: c.id,
            dedupeKey: `vendors:contract:${c.id}:${d}`,
          },
        );
        out.reminders += 1;
      });
    } catch (err) {
      logger.error({ err, societyId, contractId: id }, 'vendors:contract-reminders failed for a contract');
    }
  }
  return out;
}

/** Walks every society with an ACTIVE contract. */
export async function runContractReminders(): Promise<ContractRunResult> {
  const ids = (
    await selectRows<{ societyId: number }>(
      "SELECT DISTINCT societyId FROM vendor_contracts WHERE status = 'ACTIVE'",
      {},
    )
  ).map(r => Number(r.societyId));
  const total: ContractRunResult = { expired: 0, reminders: 0 };
  for (const societyId of ids) {
    try {
      const r = await contractRemindersForSociety(societyId);
      total.expired += r.expired;
      total.reminders += r.reminders;
    } catch (err) {
      logger.error({ err, societyId }, 'vendors:contract-reminders failed for a society');
    }
  }
  return total;
}
