import { Op } from 'sequelize';
import { Vendor } from '../../models';
import { logger } from '../../lib/logger';
import { now } from '../../lib/clock';
import { usersWithPermission } from '../access-control/access-control.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AUDIT,
  ENT,
  ENTITY,
  JOB_SCHEDULE,
  JOBS,
  LIMITS,
  NOTIFY,
  PERM,
  VENDORS_QUEUE,
  type VendorsJob,
} from './vendors.constants';
import { registerProcessor, registerRepeatable } from '../../lib/queue';
import { runContractReminders } from './vendors.contracts.jobs';
import { runWarrantyReminders } from './vendors.workorders.jobs';
import { jobMayRun } from './vendors.jobs';
import { auditVendors, notifyAfterCommit, societyCtx, todayOf, vendorsTx } from './vendors.shared';
import { daysBetween } from './vendors.time';
import { kycFlags, vsnap } from './vendors.vendors.dto';

/**
 * Part 21.1 share of `vendors:kyc-expiry` (9.1, daily 08:00): per society, (1) recompute `kycHasExpired` / `kycNextExpiryOn` of every live vendor
 * with documents, (2) `vendors.kyc_expiring` 30 and 7 days before a document's `validUntil` and on the day after it lapses (needs
 * `procurement.kyc_documents_and_expiry`; dedupe key per vendor, document, threshold and day), (3) BLACKLISTED vendors whose `blacklistedUntil`
 * has passed go back to ACTIVE (audit `vendors.vendor.status_changed`, system actor). One transaction per vendor, row locked, guards re-checked.
 * Part 21.4 adds the warranty reminders to the same job.
 */

/** The 9.1 gate of the foundation (`jobMayRun`) with the `ENTITLEMENT_INACTIVE` info log. Shared by the 21.1 jobs. */
export async function vendorsJobMayRun(societyId: number, job: VendorsJob): Promise<boolean> {
  const ok = await jobMayRun(societyId, job);
  if (!ok) logger.info({ societyId, job, code: 'ENTITLEMENT_INACTIVE' }, 'vendors job skipped for a society');
  return ok;
}

/** Societies that have at least one live vendor (the processor walks these). */
export async function societiesWithVendors(): Promise<number[]> {
  const rows = await Vendor.findAll({ attributes: ['societyId'], group: ['societyId'], raw: true });
  return rows.map(r => Number(r.societyId));
}

export interface KycRunResult {
  recomputed: number;
  reminders: number;
  reinstated: number;
}

export async function kycExpiryVendorsForSociety(societyId: number): Promise<KycRunResult> {
  const out: KycRunResult = { recomputed: 0, reminders: 0, reinstated: 0 };
  if (!(await vendorsJobMayRun(societyId, JOBS.kycExpiry))) return out;
  const ctx = await societyCtx(societyId, `vendors:${JOBS.kycExpiry}`);
  const today = todayOf(ctx);
  const notifyOn = await entitlements.isFeatureOn(societyId, ENT.kyc as never);
  const editors = notifyOn ? await usersWithPermission(societyId, PERM.vendorsEdit) : [];
  const candidates = await Vendor.findAll({
    where: {
      societyId,
      [Op.or]: [
        { kycNextExpiryOn: { [Op.ne]: null } },
        { kycHasExpired: true },
        { status: 'BLACKLISTED', blacklistedUntil: { [Op.lt]: today } },
      ],
    },
    attributes: ['id'],
    order: [['id', 'ASC']],
  });
  for (const { id } of candidates) {
    try {
      await vendorsTx(async t => {
        const v = await Vendor.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
        if (!v) return;
        const docs = v.kycDocuments ?? [];
        const flags = kycFlags(docs, today);
        if (
          flags.kycHasExpired !== !!v.kycHasExpired ||
          flags.kycNextExpiryOn !== (v.kycNextExpiryOn ?? null)
        ) {
          // maintained columns: no version bump (the office's open forms stay valid)
          await Vendor.update(flags, { where: { id: v.id }, transaction: t });
          out.recomputed += 1;
        }
        if (notifyOn && v.status !== 'INACTIVE')
          for (const d of docs) {
            if (!d.validUntil) continue;
            const left = daysBetween(today, d.validUntil);
            const threshold = LIMITS.kycReminderDays.includes(left) ? left : left === -1 ? 0 : null;
            if (threshold === null) continue;
            const recipients = [
              ...new Set([
                ...editors,
                ...(v.portalStatus === 'ENABLED' && v.portalUserId ? [v.portalUserId] : []),
              ]),
            ].map(userId => ({ userId }));
            notifyAfterCommit(
              t,
              NOTIFY.kycExpiring,
              recipients,
              {
                vendorName: v.tradeName || v.legalName,
                docType: d.docType,
                validUntil: d.validUntil,
                days: Math.max(left, 0),
              },
              {
                societyId,
                sourceType: ENTITY.vendor,
                sourceId: v.id,
                dedupeKey: `vendors:kyc:${v.id}:${d.fileId}:${threshold}:${today}`,
              },
            );
            out.reminders += 1;
          }
        if (v.status === 'BLACKLISTED' && v.blacklistedUntil && v.blacklistedUntil < today) {
          const before = vsnap(v);
          v.status = 'ACTIVE';
          v.statusReason = 'Blacklist period ended';
          v.statusChangedAt = now();
          v.blacklistedUntil = null;
          v.version += 1;
          v.updatedBy = null;
          await v.save({ transaction: t });
          await auditVendors(ctx, t, {
            action: AUDIT.vendorStatusChanged,
            entityType: ENTITY.vendor,
            entityId: v.id,
            entityLabel: v.vendorCode,
            before: { status: before?.status, blacklistedUntil: before?.blacklistedUntil },
            after: { status: 'ACTIVE', blacklistedUntil: null },
            reason: 'Blacklist period ended',
          });
          out.reinstated += 1;
        }
      });
    } catch (err) {
      logger.error({ err, societyId, vendorId: id }, 'vendors:kyc-expiry failed for a vendor');
    }
  }
  return out;
}

/** Walks every society with vendors (the 21.1 half of the `kyc-expiry` processor). */
export async function runKycExpiryVendors(): Promise<KycRunResult> {
  const total: KycRunResult = { recomputed: 0, reminders: 0, reinstated: 0 };
  for (const societyId of await societiesWithVendors()) {
    try {
      const r = await kycExpiryVendorsForSociety(societyId);
      total.recomputed += r.recomputed;
      total.reminders += r.reminders;
      total.reinstated += r.reinstated;
    } catch (err) {
      logger.error({ err, societyId }, 'vendors:kyc-expiry failed for a society');
    }
  }
  return total;
}

/**
 * 21.1 processors (one line in `registerVendorsJobs`): `kyc-expiry` daily 08:00 (part 21.4 adds its warranty reminders to this processor) and
 * `contract-reminders` daily 09:00.
 */
export function registerVendorsVendorJobs(): void {
  registerProcessor(VENDORS_QUEUE, JOBS.kycExpiry, async () => {
    const vendorsRun = await runKycExpiryVendors();
    const warrantyReminders = await runWarrantyReminders(); // 21.4: asset warranty reminders share this daily job (9.1)
    return { ...vendorsRun, warrantyReminders };
  });
  registerRepeatable(VENDORS_QUEUE, JOBS.kycExpiry, JOB_SCHEDULE[JOBS.kycExpiry]);
  registerProcessor(VENDORS_QUEUE, JOBS.contractReminders, async () => runContractReminders());
  registerRepeatable(VENDORS_QUEUE, JOBS.contractReminders, JOB_SCHEDULE[JOBS.contractReminders]);
}
