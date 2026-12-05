import { Op, QueryTypes } from 'sequelize';
import {
  DomesticHelp,
  DomesticHelpUnit,
  SocietyStaff,
  StaffAttendance,
  StaffVerification,
  sequelize,
} from '../../models';
import { addMinutes, now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { registerProcessor, registerRepeatable } from '../../lib/queue';
import { notify } from '../communication/communication.public';
import { JOBS, LIMITS, NOTIFY, STAFF_QUEUE } from './staff.constants';
import { jobMayRun } from './staff.jobs';
import { staffPorts } from './staff.ports';
import { autoCloseDue, absenceAlertDue } from './staff.rules';
import { autoCloseVisit } from './staff.presence.service';
import {
  helpsOnAbsence,
  lockHelp,
  lockStaff,
  societyCtx,
  staffSettings,
  staffTx,
  toRecipients,
  tzOf,
  unitResidentUserIds,
} from './staff.shared';
import { addYearsYmd, hhmm, localDateOf, localTimeOf, minutesOf, todayIn, zonedToUtc } from './staff.time';

/**
 * Part 20.4 jobs of queue `staff` (9.1): `absence-scan` (every 5 minutes, BR-20-36, Premium `staff.help_no_show_alert`), `auto-close-visits`
 * (hourly, BR-20-34, also for SUSPENDED societies) and `retention` (monthly on day 1 at 04:00, BR-20-58). Each processor walks the societies
 * itself, checks `jobMayRun`, and works one row per transaction with guarded updates so a repeat run changes nothing.
 */
const BATCH = 500;

const societiesWith = async (sql: string, replacements: Record<string, unknown> = {}): Promise<number[]> =>
  (await sequelize.query<{ societyId: number }>(sql, { replacements, type: QueryTypes.SELECT })).map(r =>
    Number(r.societyId),
  );

// ------------------------------------------------------------------ absence-scan (BR-20-36)
export async function runAbsenceScan(): Promise<{ alerted: number }> {
  const at = now();
  let alerted = 0;
  const sids = await societiesWith(
    `SELECT DISTINCT l.societyId FROM domestic_help_units l JOIN domestic_helps h ON h.id = l.domesticHelpId
      WHERE l.status = 'ACTIVE' AND l.absenceAlert = 1 AND h.status = 'ACTIVE' AND h.deletedAt IS NULL`,
  );
  for (const societyId of sids) {
    if (!(await jobMayRun(societyId, JOBS.absenceScan))) continue;
    try {
      const ctx = await societyCtx(societyId, 'staff-absence-scan');
      const tz = tzOf(ctx);
      const today = todayIn(at, tz);
      const nowMinutes = minutesOf(localTimeOf(at, tz));
      const settings = await staffSettings(societyId);
      let lastId = 0;
      for (;;) {
        const links = await DomesticHelpUnit.findAll({
          where: { societyId, status: 'ACTIVE', absenceAlert: true, id: { [Op.gt]: lastId } },
          include: [
            { model: DomesticHelp, as: 'help', where: { status: 'ACTIVE' }, attributes: ['id', 'name'] },
          ],
          order: [['id', 'ASC']],
          limit: BATCH,
        });
        if (!links.length) break;
        lastId = links[links.length - 1]!.id;
        const due = links.filter(l =>
          absenceAlertDue({
            today,
            nowMinutes,
            workDaysMask: l.workDaysMask,
            slot1From: hhmm(l.slot1From)!,
            graceMinutes: l.absenceGraceMinutes ?? settings.absenceGraceMinutes,
            lastAbsenceAlertDate: l.lastAbsenceAlertDate ?? null,
          }),
        );
        if (!due.length) continue;
        const absent = await helpsOnAbsence(
          societyId,
          due.map(l => l.domesticHelpId),
          today,
        );
        for (const l of due) {
          if (absent.has(l.domesticHelpId)) continue;
          const from = addMinutes(zonedToUtc(today, hhmm(l.slot1From)!, tz), -LIMITS.absenceLookbackMinutes);
          const came = await StaffAttendance.count({
            where: {
              societyId,
              recordType: 'VISIT',
              personType: 'HELP',
              domesticHelpId: l.domesticHelpId,
              voidedAt: null,
              inAt: { [Op.gte]: from },
            },
          });
          if (came) continue;
          // 9.1 guarded update: notify only when this run set the date
          const [changed] = await DomesticHelpUnit.update(
            { lastAbsenceAlertDate: today },
            {
              where: {
                id: l.id,
                status: 'ACTIVE',
                [Op.or]: [{ lastAbsenceAlertDate: null }, { lastAbsenceAlertDate: { [Op.ne]: today } }],
              },
            },
          );
          if (changed !== 1) continue;
          alerted++;
          const help = (l as unknown as { help: DomesticHelp }).help;
          const ids = await unitResidentUserIds(societyId, l.unitId);
          if (ids.length)
            await notify(
              NOTIFY.helpAbsent,
              toRecipients(ids),
              {
                helpName: help.name,
                slotFrom: hhmm(l.slot1From)!,
              },
              { societyId },
            ).catch(err => logger.error({ err, linkId: l.id }, 'staff help_absent notify failed'));
        }
      }
    } catch (err) {
      logger.error({ err, societyId }, 'staff absence-scan failed for a society');
    }
  }
  return { alerted };
}

// ------------------------------------------------------------------ auto-close-visits (BR-20-34)
export async function runAutoCloseVisits(): Promise<{ closed: number }> {
  const at = now();
  let closed = 0;
  // the shortest allowed limit is 4 hours: anything younger can never be due
  const sids = await societiesWith(
    `SELECT DISTINCT societyId FROM staff_attendance
      WHERE recordType = 'VISIT' AND outAt IS NULL AND voidedAt IS NULL AND inAt < :cut`,
    { cut: new Date(at.getTime() - 4 * 3_600_000) },
  );
  for (const societyId of sids) {
    if (!(await jobMayRun(societyId, JOBS.autoCloseVisits))) continue;
    const { autoCloseHours } = await staffSettings(societyId);
    const ctx = await societyCtx(societyId, 'staff-auto-close');
    const rows = await StaffAttendance.findAll({
      where: {
        societyId,
        recordType: 'VISIT',
        outAt: null,
        voidedAt: null,
        inAt: { [Op.lt]: new Date(at.getTime() - autoCloseHours * 3_600_000) },
      },
      attributes: ['id', 'personType', 'staffId', 'domesticHelpId'],
      order: [['inAt', 'ASC']],
      limit: BATCH,
    });
    for (const r of rows)
      try {
        const done = await staffTx(async t => {
          // BR-20-38 lock order: person, then the visit
          if (r.personType === 'STAFF') await lockStaff(societyId, r.staffId!, t).catch(() => null);
          else await lockHelp(societyId, r.domesticHelpId!, t).catch(() => null);
          const v = await StaffAttendance.findOne({
            where: { id: r.id, societyId },
            transaction: t,
            lock: t.LOCK.UPDATE,
          });
          if (!v || v.outAt || v.voidedAt || !autoCloseDue(v.inAt!, now(), autoCloseHours)) return false;
          await autoCloseVisit(ctx, v, t);
          return true;
        });
        if (done) closed++;
      } catch (err) {
        logger.error({ err, visitId: r.id }, 'staff auto-close failed for a visit');
      }
  }
  return { closed };
}

// ------------------------------------------------------------------ retention (BR-20-58)
/** Monthly (day 1, society-local) unless `force`: help visits older than 24 months; verification records of people gone more than 3 years. */
export async function runRetention(
  o: { force?: boolean } = {},
): Promise<{ visits: number; verifications: number }> {
  const at = now();
  const out = { visits: 0, verifications: 0 };
  if (!o.force && localDateOf(at).slice(8) !== '01') return out;
  const sids = await societiesWith(
    `SELECT DISTINCT societyId FROM staff_attendance WHERE personType = 'HELP' AND recordType = 'VISIT'
     UNION SELECT DISTINCT societyId FROM staff_verifications`,
  );
  for (const societyId of sids) {
    if (!(await jobMayRun(societyId, JOBS.retention))) continue;
    try {
      const ctx = await societyCtx(societyId, 'staff-retention');
      const today = todayIn(at, tzOf(ctx));
      const visitCut = zonedToUtc(
        addYearsYmd(today, -LIMITS.helpVisitRetentionMonths / 12),
        '00:00',
        tzOf(ctx),
      );
      for (;;) {
        const n = await StaffAttendance.destroy({
          where: { societyId, recordType: 'VISIT', personType: 'HELP', inAt: { [Op.lt]: visitCut } },
          limit: BATCH,
        });
        out.visits += n;
        if (n < BATCH) break;
      }
      const goneDate = addYearsYmd(today, -LIMITS.documentRetentionYears);
      const goneAt = zonedToUtc(goneDate, '00:00', tzOf(ctx));
      const [staff, help] = await Promise.all([
        SocietyStaff.findAll({
          where: {
            societyId,
            [Op.or]: [
              { status: 'EXITED', exitDate: { [Op.lt]: goneDate } },
              { deletedAt: { [Op.lt]: goneAt } },
            ],
          },
          attributes: ['id'],
          paranoid: false,
        }),
        DomesticHelp.findAll({
          where: { societyId, deletedAt: { [Op.lt]: goneAt } },
          attributes: ['id'],
          paranoid: false,
        }),
      ]);
      const or = [
        ...(staff.length ? [{ staffId: { [Op.in]: staff.map(s => s.id) } }] : []),
        ...(help.length ? [{ domesticHelpId: { [Op.in]: help.map(h => h.id) } }] : []),
      ];
      if (!or.length) continue;
      const recs = await StaffVerification.findAll({ where: { societyId, [Op.or]: or } });
      for (const v of recs) {
        for (const f of [v.documentFileId, v.backFileId])
          if (f)
            await staffPorts()
              .files.deleteForRetention(f)
              .catch(err => logger.warn({ err, fileId: f }, 'staff retention: file delete failed'));
        await v.destroy();
        out.verifications++;
      }
    } catch (err) {
      logger.error({ err, societyId }, 'staff retention failed for a society');
    }
  }
  return out;
}

export function registerPresenceJobs(): void {
  registerProcessor(STAFF_QUEUE, JOBS.absenceScan, async () => runAbsenceScan());
  registerRepeatable(STAFF_QUEUE, JOBS.absenceScan, { everyMs: 5 * 60_000 });
  registerProcessor(STAFF_QUEUE, JOBS.autoCloseVisits, async () => runAutoCloseVisits());
  registerRepeatable(STAFF_QUEUE, JOBS.autoCloseVisits, { hourlyAtMinute: 5 });
  // monthly on day 1: the scheduler has a daily slot, the processor checks the day (`force` for operators and tests)
  registerProcessor(STAFF_QUEUE, JOBS.retention, async data => runRetention({ force: !!data.force }));
  registerRepeatable(STAFF_QUEUE, JOBS.retention, { dailyAtIst: '04:00' });
}
