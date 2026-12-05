import { Op, QueryTypes } from 'sequelize';
import { DomesticHelp, DomesticHelpUnit, SocietyStaff, StaffVerification, sequelize } from '../../models';
import { logger } from '../../lib/logger';
import { registerProcessor, registerRepeatable } from '../../lib/queue';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AUDIT,
  ENTITY,
  JOB_SCHEDULE,
  JOBS,
  NOTIFY,
  PERM,
  STAFF_QUEUE,
  VERIFICATION_FEATURE,
  type PersonType,
} from './staff.constants';
import { jobMayRun } from './staff.jobs';
import { reminderDue, verificationExpired } from './staff.rules';
import {
  auditStaff,
  membersWith,
  notifyAfterCommit,
  societyCtx,
  staffSettings,
  staffTx,
  toRecipients,
  todayOf,
  unitResidentUserIds,
} from './staff.shared';
import { verificationMachine } from './staff.state';
import { addDaysYmd, daysBetween } from './staff.time';
import { refreshMirror } from './staff.verifications.service';

/**
 * `staff:verification-expiry` (9.1, BR-20-50), daily 08:00 society time. Per society: current VERIFIED records whose `expiresOn − today` is one of
 * `staff.verificationReminderDays` and differs from `lastReminderDays` get `staff.verification_expiring` (once per stage); VERIFIED records with
 * `expiresOn < today` become EXPIRED (audit `staff.verification.expired`, the person's mirror updated; current ones notify
 * `staff.verification_expired`). One transaction per record, person locked first; the status and `lastReminderDays` guards make reruns no-ops.
 * Notifications are sent only when the plan has the record type's feature (2.2).
 */
const RUN_SOCIETIES_MAX = 5000;

async function recipients(societyId: number, personType: PersonType, personId: number): Promise<number[]> {
  if (personType === 'STAFF') return membersWith(societyId, PERM.staffEdit);
  const admins = await membersWith(societyId, PERM.helpEdit);
  const links = await DomesticHelpUnit.findAll({
    where: { societyId, domesticHelpId: personId, status: 'ACTIVE' },
    attributes: ['unitId'],
  });
  const residents: number[] = [];
  for (const l of links) residents.push(...(await unitResidentUserIds(societyId, l.unitId)));
  return [...admins, ...residents];
}

export async function runVerificationExpiry(): Promise<number> {
  const ids = (
    await sequelize.query<{ societyId: number }>(
      `SELECT DISTINCT societyId FROM staff_verifications WHERE status = 'VERIFIED' AND expiresOn IS NOT NULL LIMIT ${RUN_SOCIETIES_MAX}`,
      { type: QueryTypes.SELECT },
    )
  ).map(r => Number(r.societyId));
  let done = 0;
  for (const societyId of ids) {
    try {
      if (!(await jobMayRun(societyId, JOBS.verificationExpiry))) continue;
      done += await runForSociety(societyId);
    } catch (err) {
      logger.error({ err, societyId }, 'staff:verification-expiry failed for a society');
    }
  }
  return done;
}

async function runForSociety(societyId: number): Promise<number> {
  const ctx = await societyCtx(societyId, `staff:${JOBS.verificationExpiry}`);
  const today = todayOf(ctx);
  const settings = await staffSettings(societyId);
  const days = [...settings.verificationReminderDays];
  const horizon = addDaysYmd(today, Math.max(0, ...days));
  const candidates = await StaffVerification.findAll({
    where: {
      societyId,
      status: 'VERIFIED',
      expiresOn: { [Op.ne]: null, [Op.lte]: horizon },
    },
    attributes: ['id', 'personType', 'staffId', 'domesticHelpId', 'verificationType'],
    order: [['id', 'ASC']],
  });
  const featureOn = new Map<string, boolean>();
  const canNotify = async (type: string): Promise<boolean> => {
    const key = VERIFICATION_FEATURE(type as never);
    if (!featureOn.has(key)) featureOn.set(key, await entitlements.isFeatureOn(societyId, key as never));
    return featureOn.get(key)!;
  };
  let n = 0;
  for (const c of candidates) {
    const personId = Number(c.personType === 'STAFF' ? c.staffId : c.domesticHelpId);
    const notifyOk = await canNotify(c.verificationType);
    const did = await staffTx(async t => {
      const Person = (c.personType === 'STAFF' ? SocietyStaff : DomesticHelp) as typeof SocietyStaff;
      const person = await Person.findOne({
        where: { id: personId, societyId },
        paranoid: false,
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      const v = await StaffVerification.findOne({
        where: { id: c.id, societyId },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!v || v.status !== 'VERIFIED' || !v.expiresOn) return false;
      const data = {
        personName: person?.name ?? '',
        verificationType: v.verificationType,
        expiresOn: v.expiresOn,
        verificationId: v.id,
        personType: v.personType,
        personId,
      };
      if (verificationExpired(v.expiresOn, today)) {
        await v.update(
          { status: verificationMachine.assert(v.status, 'EXPIRE'), version: v.version + 1, updatedBy: null },
          { transaction: t },
        );
        if (v.isCurrent && person) await refreshMirror(societyId, v.personType, personId, t);
        await auditStaff(ctx, t, {
          action: AUDIT.verificationExpired,
          entityType: ENTITY.verification,
          entityId: v.id,
          entityLabel: `${data.personName} ${v.verificationType}`,
          before: { status: 'VERIFIED' },
          after: { status: 'EXPIRED', expiresOn: v.expiresOn },
        });
        if (v.isCurrent && notifyOk)
          notifyAfterCommit(
            t,
            NOTIFY.verificationExpired,
            toRecipients(await recipients(societyId, v.personType, personId)),
            data,
            { societyId },
          );
        return true;
      }
      if (!v.isCurrent) return false;
      const due = reminderDue(v.expiresOn, today, days, v.lastReminderDays ?? null);
      if (due === null) return false;
      await v.update({ lastReminderDays: due }, { transaction: t, silent: true });
      if (notifyOk)
        notifyAfterCommit(
          t,
          NOTIFY.verificationExpiring,
          toRecipients(await recipients(societyId, v.personType, personId)),
          { ...data, days: daysBetween(today, v.expiresOn) },
          { societyId },
        );
      return true;
    });
    if (did) n++;
  }
  return n;
}

export function registerVerificationJobs(): void {
  registerProcessor(STAFF_QUEUE, JOBS.verificationExpiry, async () => runVerificationExpiry());
  registerRepeatable(STAFF_QUEUE, JOBS.verificationExpiry, JOB_SCHEDULE[JOBS.verificationExpiry]);
}
